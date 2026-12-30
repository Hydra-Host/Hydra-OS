# @repo/hub-zctrl-protocol

Zod schemas and names for the BullMQ wire between the hub (`apps/api`) and the zone controller (`apps/zctrl`).

## What lives here

- `CORE_SAGA_NAMES` is the one list of core saga names on the wire. Plugin sagas use the `plugin:<plugin id>:<saga>` form from `@hydrahost/plugin-sdk`.
- `CORE_SAGA_PAYLOAD_SCHEMAS` holds one decision per core saga. A Zod schema in this table is the shared payload contract, and the hub parses the payload with it before it enqueues the saga. The value `'bridgeOwned'` means that the schema still lives beside the zone controller saga. The zone controller parses every payload with the schema that its saga definition carries.
- `jobResultEnvelopeSchema` parses every `job.result` a zone controller writes to `results:inbox`. It keeps fields it does not declare, so a newer zone controller can add a field before the hub reads it.
- `teeConfigStepResultSchema` parses the `tee_config` step result.
- `ZoneControllerPresenceHashSchema` parses the presence hash each zone controller writes at `bridge:instance:<id>`. The zone controller type-checks the hash it writes against `ZoneControllerPresenceHashInput`.
- `zctrlCapabilitiesSchema` parses the capability advertisement that a zone controller carries as JSON in `capabilities_json` on the presence hash: its protocol range, its saga names and its plan format. `HUB_ZCTRL_PROTOCOL` is the protocol range constant, `{ min: 1, max: 1 }`. `intersectZctrlCapabilities` returns what all given zone controllers share, or `null` for an empty list or no common protocol version.
- `captureSessionRecordSchema` parses the session file of a BIOS capture. It is a file and not a wire message: the hub script `bios-capture-session.ts` reserves it empty before any event row and fills it only after the consent checks pass and the start row is written, and the zone controller capture kit reads it. Its keys are camelCase.

`BridgePresenceHashSchema`, `BridgePresenceHash`, `BridgePresenceHashInput`, `BRIDGE_TIMESTAMP_UNIT` and `BRIDGE_OWNED` stay exported as deprecated aliases of the names above, so an importer that still uses the old name compiles and behaves the same.

## Placement

- Cohesion: both apps must agree on these facts, and no other package owns them. `@repo/zctrl-agent-protocol` holds the zone controller agent gRPC wire. This package is its hub-side sibling.
- Consumers: `apps/api` and `apps/zctrl`. `@repo/lifecycle` may import its types. Browser code and `@repo/api-client` do not import it.
- Dependency edges: it depends on `zod` only. It imports no `@repo/database`, no Nest and no `node:` module, so it forms no cycle and never reaches the browser. Code under `apps/zctrl/src/redfish` does not import it.
- Harness: `tsc` builds it to `dist/`, and both `require` and `import` resolve to `dist/`. Types resolve to `src/`. Turbo builds it through `^build` before every app build, typecheck and test. Its `.public-paths` entry makes it public. `apps/api/Dockerfile` checks that it resolves in the deployed api tree, and the zone controller image builds it through turbo.

## Wire rules

- Wire keys are snake_case.
- A receiver accepts a new optional field one release before a sender emits it.
