### Added

- `POST /v1/addresses/utxos` and `POST /v1/addresses/txs` accept bech32 `addr_vkh` payment-key hashes, alone or mixed with addresses. Results that match both are returned once, and mixed history pages stay in chain order. Providers without a payment-credential index, such as Blockfrost, answer 501 for any request containing a credential.

### Changed

- The 400 message for these two routes now names `addr_vkh` as an accepted input.
