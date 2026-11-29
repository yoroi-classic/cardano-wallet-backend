import { z } from 'zod'
import type { Utxo, WalletTransaction } from '../../domain/types/transactions.js'
import type { AddressCapability } from '../capabilities/addresses.js'
import { ProviderError } from '../../domain/errors.js'
import type { BlockfrostClient } from './client.js'
import { mapWithConcurrency } from './concurrency.js'
import { notImplemented } from './not-implemented.js'
import { amountList, splitAmount } from './schema.js'
import { resolveBlockHeights, retryUtxoScanAfterRollback } from './blocks.js'
import { addressSetTxHistory } from './tx-info.js'

// How many address lookups this driver keeps in flight at once. Blockfrost answers "used" as a
// per-address 200/404, so a wallet restore turns into one request per address; a modest ceiling
// overlaps the round trips without opening hundreds of authenticated connections at once and
// tripping the rate limiter for the whole batch.
const ADDRESS_LOOKUP_CONCURRENCY = 10

// The same modest fan-out for the per-address utxo reads. Each is itself a paged walk, so the
// requests are already spread over time; the ceiling keeps a large address set from opening one
// connection per address at once.
const ADDRESS_UTXO_CONCURRENCY = 10

// Blockfrost's own documented maximum per utxo page. Unlike a wallet's own stake account, an
// address given here can be an arbitrary one — an exchange or script address with a very large
// UTxO set — so this walk pages through everything rather than capping at a wallet-sized bound.
const UTXO_PAGE_SIZE = 100
// A runaway guard only, set far above any real address (one million UTxOs), so a broken upstream
// that never returns a short page cannot loop forever. It is not a functional limit: a legitimately
// large address pages to completion well under it.
const UTXO_MAX_PAGES = 10_000
// Offset pages have no snapshot token. Require two consecutive complete walks to agree, allowing
// one additional walk after observed churn, just like the account UTxO reader.
const UTXO_CONSISTENCY_SCANS = 3

// A minimal projection of `address_content` (Blockfrost OpenAPI spec, `/addresses/{address}`).
// We only need to know whether the address exists at all, so this is a light shape check
// rather than the full schema — the same minimal-validation approach the Koios driver takes
// for its own `address_info` row.
const addressRow = z.object({ address: z.string() })

// One row of `address_utxo_content` (Blockfrost OpenAPI spec, `/addresses/{address}/utxos`). The
// `address` is carried on the row, but a query is scoped to a single address anyway, so it is read
// leniently and the queried address stands in if a row ever omits it. `tx_index` is documented
// deprecated in favour of `output_index`, so it is not read.
const addressUtxoRow = z.object({
  address: z.string().nullish(),
  tx_hash: z.string(),
  output_index: z.number().int().nonnegative(),
  amount: amountList,
  // Creation block, as a hash. Required by the spec, and read strictly because it is the only
  // route to the creation height this provider can offer: unlike Koios, Blockfrost puts no height
  // on the row. Resolved through blocks.ts, once per distinct block.
  block: z.string(),
  data_hash: z.string().nullish(),
  inline_datum: z.string().nullish(),
  reference_script_hash: z.string().nullish(),
})

function mapUtxo(
  row: z.infer<typeof addressUtxoRow>,
  queriedAddress: string,
  blockHeights: ReadonlyMap<string, number>,
): Utxo {
  const { value, assets } = splitAmount(row.amount)
  const blockHeight = blockHeights.get(row.block)
  if (blockHeight === undefined) {
    // Unreachable while the heights are resolved from these same rows, which is why it throws
    // rather than substituting anything: a UTxO that reached a client with a fabricated creation
    // height would be persisted as though we had authority for it.
    throw new ProviderError('blockfrost utxo references a block whose height was not resolved')
  }
  return {
    txHash: row.tx_hash,
    outputIndex: row.output_index,
    address: row.address ?? queriedAddress,
    blockHeight,
    value,
    assets,
    datumHash: row.data_hash ?? undefined,
    inlineDatum: row.inline_datum ?? undefined,
    referenceScriptHash: row.reference_script_hash ?? undefined,
  }
}

/**
 * Every UTxO row controlled by one address, walked page by page until a short page ends it.
 * Rows are returned unmapped: creation heights are resolved once across the whole merged set by
 * the caller, so mapping cannot happen until every address has been read. A never-used
 * address answers 404, meaning it controls nothing rather than being an error. The whole set is
 * returned however large it is; the page ceiling is only a runaway guard against an upstream that
 * never shortens a page, not a limit on a real address.
 */
async function fetchAddressUtxos(
  client: BlockfrostClient,
  address: string,
): Promise<AddressUtxoScan> {
  const path = `/addresses/${encodeURIComponent(address)}/utxos`
  const rows: z.infer<typeof addressUtxoRow>[] = []
  const keys: string[] = []
  const seen = new Set<string>()
  let hasDuplicate = false

  const append = (pageRows: z.infer<typeof addressUtxoRow>[]): void => {
    for (const row of pageRows) {
      const key = `${row.tx_hash}#${row.output_index}`
      if (seen.has(key)) hasDuplicate = true
      seen.add(key)
      keys.push(key)
      rows.push(row)
    }
  }

  for (let page = 1; page <= UTXO_MAX_PAGES; page += 1) {
    const pageRows = await client.getOrUndefined(
      z.array(addressUtxoRow),
      `${path}?count=${UTXO_PAGE_SIZE}&page=${page}&order=asc`,
    )
    if (pageRows === undefined) {
      if (page === 1) return { rows: [], keys: [], needsVerification: false, hasDuplicate: false }
      throw new ProviderError('blockfrost address utxos changed during paged read; retry')
    }
    append(pageRows)
    if (pageRows.length < UTXO_PAGE_SIZE) {
      return { rows, keys, needsVerification: page > 1, hasDuplicate }
    }
  }

  const probe = await client.getOrUndefined(
    z.array(addressUtxoRow),
    `${path}?count=${UTXO_PAGE_SIZE}&page=${UTXO_MAX_PAGES + 1}&order=asc`,
  )
  if (probe === undefined || probe.length === 0) {
    return { rows, keys, needsVerification: true, hasDuplicate }
  }
  // Only reachable if an address returns a million UTxOs without ever shortening a page, which no
  // real address does; surfacing it loudly beats looping without end against a misbehaving upstream.
  throw new ProviderError(
    `blockfrost address utxos exceed this provider's ${UTXO_MAX_PAGES * UTXO_PAGE_SIZE}-utxo runaway guard`,
  )
}

interface AddressUtxoScan {
  rows: z.infer<typeof addressUtxoRow>[]
  keys: string[]
  needsVerification: boolean
  hasDuplicate: boolean
}

function sameKeys(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index])
}

export function createAddressMethods(client: BlockfrostClient): AddressCapability {
  return {
    async filterUsedAddresses(addresses: string[]): Promise<string[]> {
      if (addresses.length === 0) return []

      // Blockfrost has no batch form of this question, unlike Koios's single `/address_info`
      // POST: "used" is 200 vs 404 on a per-address resource. Run the checks with a bounded pool
      // rather than one at a time or all at once, and keep each result at its input index so a
      // straight filter below preserves the caller's order, exactly as Koios's version promises.
      const checks = await mapWithConcurrency(
        addresses,
        ADDRESS_LOOKUP_CONCURRENCY,
        async (address) => {
          const row = await client.getOrUndefined(
            addressRow,
            `/addresses/${encodeURIComponent(address)}`,
          )
          return row !== undefined
        },
      )
      return addresses.filter((_address, i) => checks[i] === true)
    },

    // async so notImplemented()'s synchronous throw becomes a rejected promise rather than escaping
    // the call before a caller's `await` sees it. See the note in assets.ts.
    async filterUsedPaymentCredentials(_paymentCredentials: string[]): Promise<string[]> {
      // Blockfrost exposes no payment-credential index. Every address resource is keyed by a full
      // bech32 address, and there is no equivalent of Koios's `/credential_txs` or `/credential_utxos`
      // that would answer usage for a bare payment credential, nor any way to enumerate the addresses
      // that share one. So there is no honest implementation of this read on Blockfrost, and faking it
      // (deriving addresses, or scanning) would be guesswork; it stays a 501. A base Shelley wallet can
      // use `filterUsedAddresses` with its derived addresses instead. See issue #111.
      return notImplemented(
        'filterUsedPaymentCredentials',
        'blockfrost exposes no payment-credential index; there is no endpoint that resolves usage ' +
          'by payment credential the way koios /credential_txs does, so this read cannot be served ' +
          'on blockfrost — use filterUsedAddresses with derived addresses instead (see issue #111)',
      )
    },

    async getUtxosByAddresses(addresses: string[]): Promise<Utxo[]> {
      if (addresses.length === 0) return []
      return retryUtxoScanAfterRollback(async () => {
        // Blockfrost has no batch utxo endpoint, so read each address's utxos under a bounded
        // fan-out and merge them in caller order, preserving Koios's merged-set semantics.
        const perAddress = await mapWithConcurrency(
          addresses,
          ADDRESS_UTXO_CONCURRENCY,
          async (address): Promise<z.infer<typeof addressUtxoRow>[]> => {
            let previous = await fetchAddressUtxos(client, address)
            if (!previous.needsVerification && !previous.hasDuplicate) return previous.rows

            for (let scan = 2; scan <= UTXO_CONSISTENCY_SCANS; scan += 1) {
              const current = await fetchAddressUtxos(client, address)
              if (
                !previous.hasDuplicate &&
                !current.hasDuplicate &&
                sameKeys(previous.keys, current.keys)
              ) {
                return current.rows
              }
              previous = current
            }

            throw new ProviderError('blockfrost address utxos changed during paged read; retry')
          },
        )
        // Resolve creation heights across the whole merged set rather than per address: several
        // addresses of one wallet are routinely paid by the same transaction, so deduplicating
        // globally collapses lookups that a per-address pass would repeat. If a rollback removes
        // one of those blocks, retry this entire scan so returned UTxOs share a consistent view.
        const blockHeights = await resolveBlockHeights(
          client,
          perAddress.flat().map((row) => row.block),
        )
        return perAddress.flatMap((rows, index) =>
          rows.map((row) => mapUtxo(row, addresses[index] as string, blockHeights)),
        )
      })
    },

    async getUtxosByPaymentCredentials(_paymentCredentials: string[]): Promise<Utxo[]> {
      return notImplemented(
        'getUtxosByPaymentCredentials',
        'blockfrost exposes no payment-credential UTxO index; use Koios for credential-keyed reads',
      )
    },

    async getTxHistoryByAddresses(
      addresses: string[],
      afterBlock?: number,
    ): Promise<WalletTransaction[]> {
      // Same shared walk the stake-account history uses once it has enumerated its addresses: read
      // each address's transactions, dedup a self-transfer by hash, page oldest-first on afterBlock,
      // and hydrate. Empty input short-circuits inside.
      return addressSetTxHistory(client, addresses, afterBlock)
    },

    async getTxHistoryByPaymentCredentials(
      _paymentCredentials: string[],
      _afterBlock?: number,
      _addresses?: string[],
    ): Promise<WalletTransaction[]> {
      return notImplemented(
        'getTxHistoryByPaymentCredentials',
        'blockfrost exposes no payment-credential history index; use Koios for credential-keyed reads',
      )
    },
  }
}
