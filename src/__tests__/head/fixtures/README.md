# Head test fixtures

- `preprod-shelley-genesis.json`: preprod's Shelley genesis, from the cardano-node 11.1.3 image, with `systemStart` moved to 2022-06-20. An offline head counts slots linearly from `systemStart`, while preprod counts its first day in Byron slots: slot 86400 began on 2022-06-21. Starting the count one day earlier makes the offline head's slot equal preprod's at every moment, so an offer's validity, taken from preprod's tip, means the same inside the head.
- `head-protocol-parameters.json`: the ledger parameters hydra-node 2.4.2 ships for heads (`hydra-cluster/config/protocol-parameters.json`): mainnet's, with zero fees.
