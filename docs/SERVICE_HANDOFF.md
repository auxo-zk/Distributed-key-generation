# DKG service and committee app: handoff

For the agents that work on the DKG backend (`auxo-server`) and update the committee app (`frontend-committee-auxo`). This document defines what they share. Both use `@auxo-dev/dkg` 1.0.0 with o1js 3.1.0. That version is not on npm yet: see "Package" below.

**Status:** the member functions are tested in Chrome 159 with real proofs, for the largest committee (20 members, threshold 15) and the largest vector (1,008 values). The backend is implemented in the branch `dkg-v1` of `auxo-server`, and tested from a new committee to decrypted totals on a local network without proofs. Nothing has run on a real network yet, and the app is not updated yet.

## 1. Overview

A committee generates keys in batches of 7 (`BATCH_SIZE` below, which the package does not export), then decrypts totals that were encrypted with them.

| Step | Who | Contract method |
|---|---|---|
| Create a committee contract, set its members | Owner | `CommitteeRegistryContract.create`, `CommitteeContract.setCommittee` |
| Open a batch | Server | `CommitteeContract.open` |
| **Deal** | At least T members | `CommitteeContract.deal` |
| Close the batch and store its keys | Server | `close`, then `finalize` or `abort` |
| Create a request contract | Owner of the use case | `RequestRegistryContract.create` |
| Reserve keys for a request contract | Owner, or anyone who pays | `CommitteeContract.reserveKey` |
| Open a request for a total | Server | `RequestContract.open` |
| **Respond**, once for each chunk | At least T members for every chunk | `RequestContract.respond` |
| Decrypt and publish the result | Server | `RequestContract.finalize` |

Members only act in the two bold steps. They create a proof in the browser, and the server sends the transaction and pays its fee.

The committee app does not create request contracts: the owner of a use case does it with a script, using `GET /requests/next-witness`. `slot` must be `REQUESTER_STATE_INDEX.TALLY` for the standard `RequesterContract`. Keys are reserved for the address of the request contract, so it comes first.

Contracts and keys of the old version cannot be imported.

What differs from the old version:

- A member acts once for each batch, not in two rounds for each key.
- A member keeps **one** secret, the member key. Shares are recalculated from it and public dealings.
- There are no rollup, storage or process trees to synchronise, and no `/storages` or `/method-inputs` endpoints.

### Package

Until 1.0.0 is published, install the local package file. It is not in git, so it only exists on the computer where it was built:

```json
"dependencies": {
    "@auxo-dev/dkg": "file:../Distributed-key-generation/pkg/auxo-dev-dkg-1.0.0-local.2.tgz",
    "o1js": "3.1.0"
}
```

To build it: `npm run build:publish`, then `npm pack --ignore-scripts --pack-destination pkg`. Give every new build a new file name (`local.3`), because npm keeps the old content for a known name.

- **Use exactly o1js 3.1.0 and auxo-libs 2.3.0**, the versions of the package. `npm ls o1js` must show only one version: two copies in one process cause errors.
- **`local.2` uses auxo-libs 2.3.0**, so change both versions together. All circuits and approved verification keys are the same as in `local.1`. `callerPermissions` and `lengthMask` moved to `Utils` of auxo-libs. Do not import small helpers such as `range` or `sum` from `@auxo-dev/dkg`: they are exported by accident.
- **The registries can now be deployed on a test network.** All real-proof tests pass with auxo-libs 2.3.0. The approved verification keys are part of the registries, so a later change of these keys would need new ones.
- The path above does not work in Docker or CI, for example with the app's `Dockerfile`. Copy the package file into the repository there.

## 2. Rules for both

1. **The server has no authority.** It does only what anyone could do. Its own key pays fees and nothing else.
2. **The server never receives a member key, a share, or a wallet key**, not even encrypted.
3. **The app does not trust the server.** `Member` checks the server's data against the network. This only helps if the app has its own Mina node URL and registry addresses. Both must be in the app's build, and must never come from the server.
4. **Never log or send secrets**, including in error reports.

## 3. Member functions

```ts
import { Member, BatchTask, RequestTask, DealingProgram, ResponseProgram } from '@auxo-dev/dkg';

const member = new Member(memberKey, {
    committees: COMMITTEE_REGISTRY, // constants of the app
    requests: REQUEST_REGISTRY,
});

await DealingProgram.compile();
const dealing = await member.deal(BatchTask.fromJSON(batchTaskJson));
send(dealing.toJSON());

await ResponseProgram.compile();
const task = RequestTask.fromJSON(requestTaskJson);
for (let chunk = 0; chunk < task.points.length; chunk++)
    send((await member.respond(task, chunk)).toJSON());
```

Set the network with `Mina.setActiveInstance(Mina.Network(...))` first. Members do not need to compile any contract.

| Measured in Chrome (10-core Mac) | Time |
|---|---:|
| Compile `DealingProgram`, without cache | 17–19 s |
| `deal` | 10 s |
| Compile `ResponseProgram`, without cache | 6 s |
| `respond`, for each chunk | 10 s |

A vector has one chunk for every 144 values, so at most 7 chunks.

`deal` and `respond` throw a `MemberError` with one of these codes:

| `code` | Meaning | App |
|---|---|---|
| `NETWORK` | The Mina node cannot be read, or the account does not exist | Let the member retry |
| `NOT_REGISTERED` | Not created by the trusted registry, or its witness is outdated | Fetch the task again once, then show an error |
| `NOT_MEMBER` | The member key is not in this committee | Ask for the correct key |
| `NOT_OPEN` | The batch or request does not accept submissions | Refresh |
| `TOO_EARLY` | The request opened less than 30 minutes ago, counted from the last slot when it could open | Show when it is possible |
| `INCORRECT_DATA` | The committee or points differ from the network | Fetch again once, then warn about the server |
| `INCORRECT_SHARE` | The dealings do not give this member's share | Warn about the server, and stop the other chunks too. **Never retry automatically**, not even after a reload |

- **`TOO_EARLY`** protects against blocks being replaced. Two different totals decrypted with the same key would reveal their difference.
- **`INCORRECT_SHARE`**: a dishonest server could learn one bit about shares from each attempt, by watching whether a response arrives.

A Web Worker's `postMessage` drops `code` from errors. Send `{ code, message }` explicitly.

## 4. HTTP API

All bodies are JSON. Contracts are identified by their base58 address. `position` is a member's index in the committee, starting at 0. Field elements are decimal strings.

### Reading

| Endpoint | Returns |
|---|---|
| `GET /committees?member=<publicKey>` | Committees, optionally only those with this current member |
| `GET /committees/:address` | `CommitteeInfo` |
| `GET /committees/:address/batch-task` | `BatchTaskJSON`, or 404 if no batch is open |
| `GET /committees/:address/keys` | `KeyInfo[]` |
| `GET /requests?committee=<address>&member=<publicKey>` | `RequestInfo[]`. Both filters are optional. `member` searches `RequestInfo.members`, not the current committee |
| `GET /requests/:address` | `RequestInfo` of the current or latest request, or 404 if there was none |
| `GET /requests/:address/task?position=<n>` | `RequestTaskJSON`, or 404 if no request is open |
| `GET /requests/:address/results/:key` | `{ key, values: string[] }`, or 404 if it is not finished or has expired |
| `GET /submissions/:id` | `SubmissionInfo` |
| `GET /committees/next-witness` | `CommitteeWitness.toJSON` for `CommitteeRegistryContract.create` |
| `GET /committees/:address/next-reservation-witness` | `ReservationWitness.toJSON` for `reserveKey` |
| `GET /requests/next-witness?committee=<address>` | `{ registryRoot, committeeWitness, witness }` for `RequestRegistryContract.create` |

### Writing

| Endpoint | Body | Returns |
|---|---|---|
| `POST /committees/:address/dealings` | `DealingSubmissionJSON`, 76 KB | 202 and `{ id }` |
| `POST /requests/:address/responses` | `ResponseSubmissionJSON`, 42 KB | 202 and `{ id }` |
| `PUT /committees/:address/members` | `{ committee }` | 204 |

`PUT .../members` is needed because the network only stores the hash of a committee. The app calls it after `setCommittee` is included. The server accepts it only if `Committee.hash()` equals the current `committeeHash` on the network, or that of a finished batch in a `finalized` event, so it needs no login. Earlier batches matter because anyone can open a batch, so a committee can generate keys and be replaced before the server receives its members. The server does not open batches of a committee whose members it does not know.

The body is `Committee.toJSON` with all 20 keys, where unused ones are zero. It has no names, because nothing could verify them: the app can keep its own labels on the device.

Witnesses are for transactions that depend on the current state, so another transaction can make them fail before they are included. Fetch the witness just before proving. If the transaction fails, fetch a new one, prove and sign again.

| Method | Fails if this is included first |
|---|---|
| `CommitteeRegistryContract.create` | Another committee is created |
| `reserveKey` | A reservation, a finished batch, or new settings or owner of the same committee |
| `RequestRegistryContract.create` | Another request contract or committee is created |

### Errors

Errors have the body `{ code, message }`. `SubmissionInfo.error` uses the same codes.

| Status | `code` | Meaning |
|---|---|---|
| 400, 413 | `INVALID` | Incorrect body, values or proof. 413: larger than 200 KB |
| 403 | `NOT_SERVED` | Only in `approved` mode: the contract is not in the list, see section 5 |
| 404 | `NOT_FOUND` | |
| 409 | `NOT_OPEN` | The batch or request does not accept submissions, or its deadline is too close |
| 409 | `DUPLICATE` | A verified submission of the same member (and chunk) is included or in progress |
| 429 | `TOO_MANY` | More than 300 requests, or 20 to the same writing endpoint, in a minute from one IP address. Also if too many submissions are waiting |
| 500 | `INTERNAL` | An error of the server |
| 503 | `NOT_SYNCED` | The server's data does not match the network yet. Retry later |

The app is on another origin, so it must be in `CORS_ORIGINS` of the server.

### Types

`BatchTaskJSON`, `RequestTaskJSON`, `DealingSubmissionJSON` and `ResponseSubmissionJSON` are exported by the package. Always use the `toJSON` and `fromJSON` of their classes. The largest `RequestTaskJSON` is 0.9 MB, so compress responses.

```ts
type CommitteeInfo = {
    address: string;
    isServed: boolean; // whether the server pays for its transactions
    owner: string | null; // null: settings are locked
    committeeHash: string | null; // null: members were never set
    // Current ones, see RequestInfo. null: never set, or the server does not know them
    threshold: number | null;
    members: { position: number; publicKey: string }[] | null;
    settings: { window: number; poolLimit: number; reserveMode: 'OWNER' | 'PAID'; price: string; treasury: string };
    batchCount: number;
    reservedKeys: number;
    batch: { phase: 'OPEN' | 'CLOSED'; session: string; deadline: number; dealers: number[] } | null; // null: idle
};
type KeyInfo = { index: number; publicKey: string; customer: string | null };
type RequestInfo = {
    address: string;
    committee: string;
    key: number;
    members: { position: number; publicKey: string }[] | null; // committee that generated the key, null: unknown
    status: 'OPEN' | 'FINALIZED' | 'EXPIRED';
    threshold: number;
    chunks: number;
    availableFrom: number; // slot, see TOO_EARLY
    deadline: number; // slot
    responses: { position: number; chunks: number[] }[]; // included on the network
};
type SubmissionInfo = { id: string; status: 'CHECKING' | 'SENT' | 'INCLUDED' | 'REJECTED'; transaction?: string; error?: { code: string; message: string } };
```

- The owner can replace a committee between batches, but only the members who generated a key can respond for it. Take the `position` for `GET /requests/:address/task` from `RequestInfo.members`, never from `CommitteeInfo.members`. The same member can have different positions in both.
- If `committeeHash` is set but `members` is `null`, the app of the owner sends `PUT .../members` again.
- `session` is the result of `calculateSessionId`, not the number in the state of the contract. `session` in events and dealings is the same ID.
- `key` is the index in the committee, across all batches. Its batch is `floor(key / BATCH_SIZE)`, and its position in the `KeyTree` of that batch is `key % BATCH_SIZE`.
- `responses` only includes those of the current request: the actions also contain earlier ones, with another `request`.
- `values` comes from `PackedValues.toValues()`, cut to `groups * GROUP_SIZE` values of the collection.
- `publicKey` is a base58 `PublicKey`. Convert it with `toGroup()` for `Committee.fromKeys`.
- Deadlines are Mina slots of 90 seconds since genesis, not timestamps. To show the remaining time, compare them with `fetchCurrentSlot()`.
- `availableFrom` is `expiry - REQUEST_LIMITS.EXPIRY + CONFIRMATION_DELAY`, using `expiry` from the request contract.

## 5. Backend

The backend is the branch `dkg-v1` of `auxo-server`, which only contains this service. The funding platform and the old DKG code stay in its other branches, on o1js 0.18: the two cannot run in one process. **Do not deploy this branch to the address of the old server**, because the funding app still uses it.

Its `README.md` and `.env.example` describe the processes and settings. The rest of this section is what it has to do, and why.

- It uses NestJS for the API and MongoDB, without Redis or Bull. Submissions are in the database, and every worker repeats its jobs from the state of the network, so nothing is lost if one stops.
- Jobs must not hide errors, and fetching must fail instead of returning `undefined`.
- Network URLs and addresses are only in the environment.

### Which contracts to serve

The setting `SERVE_MODE` selects the mode:

| Mode | Serves |
|---|---|
| `all` (default) | Every committee and request contract of the trusted registries |
| `approved` | Only the committees and request contracts listed in `APPROVED_CONTRACTS` |

In `approved` mode, index and show the others with `isServed: false`, but do not run jobs or accept submissions for them. Changing the mode needs a restart.

Anyone can register contracts, so in `all` mode strangers can spend the server's fees and hours of proving. Watch the balance of the fee payers, and switch to `approved` if this happens.

### Checking submissions

Everyone can call the two `POST` endpoints, and the server pays for the transactions. Check in this order, and stop at the first failure:

1. The body is small enough and parses with `fromJSON`. The address in the body equals the one in the URL.
2. The contract is served in the current mode. The batch or request is open, with enough slots left to be included. Nothing from the same member (and chunk) is included, or in progress **with a verified proof**.
3. The values match the network. Dealing: `session`, `committeeHash`, and `proof.publicOutput` equals `dealing.hash()`. Response: `tally`, `encryptedR`, `keyRoot`, `keyEntry`, and `proof.publicOutput` equals `points.hash()`. The contract methods list every condition.
4. The proof is valid: `verify(proof, verificationKey)` takes about 1 s.

Then check for duplicates again, reserve the place of the member (and chunk), and send the transaction. A submission whose proof is not verified must never block another one: anyone can write the position of another member in it.

Steps 1 to 3 give an error immediately. Step 4 happens after the 202 response, with status `CHECKING`. Limit requests by IP address before step 4, also for `PUT .../members`.

A proof stays correct until the batch or request closes. If a transaction is lost or fails for another reason, send it again instead of asking the member. Use `REJECTED` only if it can never be included.

A member can also submit directly to the network, so always read dealings and responses from actions, never from submissions.

### Data to keep

| Data | Source |
|---|---|
| `RegistryStorage` of committees | `created` events of the committee registry |
| `RegistryStorage(RequestContractRecord.calculateLeaf)` | `created` events of the request registry |
| `CommitteeStorage`: batches, reservations | `finalized` and `reserved` events of each committee contract |
| `RequestStorage`: finished requests | `finalized` and `expired` events of each request contract |
| Encrypted total of each request (`EncryptedTotal`) | `started` and `published` events of the `RequesterContract`, then `fetchSubmissions` → `QueueSum` → `toTotal(groups)`. Its tally must match the one in the request contract |
| Action state after each closed batch, also aborted ones | See "Batches settled by others" |
| Members of each committee, by hash | `PUT .../members`. Keep old ones: earlier keys belong to them |
| `KeyTree` and counted dealings of each batch | `keys` of `proveSettlement`, and `getCountedDealings` |

**Archive nodes only search a limited number of blocks**, by default the latest 10,000 (about 3 weeks), and o1js does not ask for more. Older events are missing without an error, and older actions are missing or cause one. So query ranges of blocks, from the one where the registries were deployed. `completeHistory` in `auxo-server` does this for a whole network instance, including `fetchBatchActions`, `fetchSubmissions` and `fetchResponses` of the package. Scripts that use old events or actions need it too.

`fetchEvents` returns the newest event first. Compare the root of each storage with the network after every update. If it differs, the data is late or blocks were replaced: build the storage again from all events, and return `NOT_SYNCED` until it matches. Otherwise members get `NOT_REGISTERED` or `INCORRECT_DATA`.

- **Total:** `RequestTask.points` is `total.R`, and `proveDecryption` needs both parts. This only works for the standard `RequesterContract`. Any other requester has to give its total to the server.
- **Open batches:** `fetchBatchActions` fails until the batch is closed. For `dealers` and duplicates, use `Mina.fetchActions` from `cursor`, then `getCountedDealings`.
- **Batches settled by others:** anyone can call `finalize`, which replaces `cursor`. The start of a batch is the action state after the closing marker of the previous one, so store it for every batch. The first one starts at `Reducer.initialActionState`.
- **Keys without proofs:** to get the `keys` of a batch that is already settled, run `proveSettlement` after compiling `DealingProgram`, `FoldProgram` and `SettlementProgram` with `{ proofsEnabled: false }`. This takes seconds. Use a separate process, because its proofs are not valid. Compare `keys.root` with `keyRoot` of the batch.

If the server loses the dealings of a batch, they can be recovered from an archive node. Without them, members cannot respond.

### Jobs

| Job | When | How |
|---|---|---|
| Open a batch | Idle, members are known, and the pool has space for 7 keys. Not directly after an aborted batch, see below | `open(deadline)` |
| Close it | After the deadline | `close()` |
| Settle it | Closed | `fetchBatchActions` → `proveSettlement` → `finalize`, or `abort` without `keys` |
| Publish a total | The collection is stopped, and has at least one submission | `fetchSubmissions` → `proveSum`, `proveTotal` → `publishTotal` |
| Open a request | The requester published a tally | `RequestContract.open(…, deadline)` |
| Decrypt | Every chunk has responses from T members, not always the same ones | `fetchResponses` → `proveDecryption` → `finalize` |
| Extend | Not enough responses after the quiet period | `extend(deadline)` |
| Expire | After `expiry`, and there are not enough responses to decrypt | `expire(witness)` |

- **Others can do every job too.** Read the state just before proving and before sending. If a transaction fails, read it again: the job may be done, or a root may have changed.
- **Deadlines:** `open` and `extend` only accept a deadline from `window` to `window + OPEN_DELAY` slots after the slot in which they are included. Use the current slot + `window` + 15, with `window` from the settings of the committee or from the request contract. If it is not included in time, prove it again with a new deadline. With this deadline, `extend` works from 86 slots after the old deadline, not 80.
- **After an aborted batch**, wait 1 hour before opening another one. Double the time after each further failure in a row, up to 1 day. Start again from no wait after a successful batch, or when the owner changes the committee or settings. Both times are settings of the server. Without a wait, the server pays for failed batches forever, and the owner has no time to change the committee: `setCommittee`, `setSettings` and `lockSettings` only work while no batch is open or closed.
- **`expire` is final:** the key stays used and the total can never be decrypted. If there are enough responses, decrypt instead, even after `expiry`.
- `proveSum` fails without submissions. Skip such a collection: the use case can start the next one.
- `minimum` for `proveTotal` is `minimumEntries` of the requester. `threshold` and `request` for `proveDecryption` are `threshold` and `count` of the request contract, not of the current committee.
- Decryption can start before the deadline. `finalize` fails if 5 or more responses were added after `fetchResponses`, so if that happens, fetch and prove again. After the deadline none can be added until `extend`, which needs 2 quiet hours first.
- `proveDecryption` needs the largest possible value of a total (`search.max`). It depends on the use case, so it is a setting (`MAX_TOTAL`), also for each request contract (`MAX_TOTALS`).
- `start` for `proveSettlement` and `fetchBatchActions` is the contract's `cursor`, read before `finalize`.
- `src/scripts/fullRun.ts` runs every step from start to end. The helpers in `src/tests/helpers/member.ts` show how to build both tasks, but `createRequestTask` only works for the first batch: use `key % BATCH_SIZE` for `getKeyWitness`, and the committee and dealings of the key's batch.
- Users' encryptions go through the contract of each use case, so they are not part of this service.

### Resources

Compile only what a process needs, in this order:

| Process | Programs and contracts |
|---|---|
| Batches: open, deal, close, settle | `DealingProgram`, `FoldProgram`, `SettlementProgram`, `CommitteeContract` |
| Totals | `EncryptionProgram`, `EncryptionBatchProgram`, `SumProgram`, `TotalProgram`, `RequesterContract` |
| Keys: `keys` of settled batches | `DealingProgram`, `FoldProgram`, `SettlementProgram`, all with `{ proofsEnabled: false }` |
| Requests: open, respond, extend, expire. Decryption: the same programs in another process | `ResponseProgram`, `QueueProgram`, `CombinationProgram`, `DecryptionProgram`, `RequestContract` |

- Call `setBackend('native')` before anything else. WebAssembly does not have enough memory for all programs.
- o1js cannot create proofs at the same time in one process. Use one process for each kind of job. A decryption would block responses to other requests for up to 28 minutes, so send responses from another process than the one that decrypts.
- The largest decryption takes 28 minutes in one process, and 19 minutes with 3 extra processes, using about 2 GB each. See the `run` parameter of `proveDecryption`. `auxo-server` has copies of our old `combinationPool.ts` and of `src/scripts/combinationWorker.ts`, which is not part of the package. Replace the pool by `ProcessPool` from `@auxo-dev/auxo-libs/node`, which gets the path of the worker as its first parameter.
- Use one fee payer for each process that sends transactions, to avoid nonce conflicts.

## 6. Committee app

### Screens

| Screen | Content |
|---|---|
| Committees | List, details and members. Create a committee |
| My tasks | Open batches and requests of the member, their deadline, and whether the member has already submitted. Find requests with `GET /requests?member=`, so former members see them too |
| Deal | One button, progress, then the status of the submission |
| Respond | One button for all chunks. Continue with the missing chunks after a reload. Store the `id` of each submission on the device, because only included ones are in `responses` |
| Keys and requests | Read only: keys, reservations, requests, results |
| Member key | Create, back up, restore |

Remove: both contribution rounds, the encryption and task pages (they belong to use cases), and every function in `src/libs/AppWorker/zkFunction.ts` that uses the old contracts. Also remove the old files in `public/Caches` and their list in `src/states/cache.tsx`: they do not match the new programs. The URLs of the server and the Mina node are fixed to `127.0.0.1` in `src/services/baseUrl.ts` and `zkFunction.ts`: use build settings.

### Member key

- Create it with `PrivateKey.random()`. It is **not** the key of the wallet, and must not be used for anything else.
- Give the public key, `key.toPublicKey().toBase58()`, to the owner of the committee.
- Store it encrypted with a password (for example PBKDF2 and AES-GCM of WebCrypto). The current app stores secrets unencrypted in `localStorage`, and prints uploaded ones with `console.log` in `KeysContributionAction.tsx`: remove both. Offer a download of old secrets before deleting them: they may still be needed for keys of the old version.
- **Require a downloaded, encrypted backup before the public key is shown.** A lost key cannot be recovered, and that member can no longer respond for any earlier batch. If more than N - T members lose theirs, those keys are lost.
- Decrypt it only inside the worker, when it is needed.

### Owner transactions

`setCommittee`, `setSettings`, `setOwner`, `lockSettings` and `reserveKey` in `OWNER` mode need the owner's signature. Anyone can send `create`, and `reserveKey` in `PAID` mode, where the sender pays the price. Create and prove them in the browser, and let the wallet sign. **Do not sign a transaction that the server built.**

For methods of `CommitteeContract`, compile `DealingProgram`, `FoldProgram`, `SettlementProgram` and `CommitteeContract`, in this order. In Chrome this takes 80 s without cache, then 5 s for `setCommittee`. It uses several GB of memory, so do it in its own worker and only when needed.

- `create` only needs `CommitteeRegistryContract.compile()`, which takes seconds. The sender pays for the new account with `AccountUpdate.fundNewAccount`. It also needs a signature with the new account's key: `PrivateKey.random()`, not needed afterwards. Sign with this key in the app, before the wallet signs.
- `setCommittee`, `setSettings` and `lockSettings` fail while a batch is open or closed. Show when they are possible.
- Check values before proving:
  - Committee: 1 ≤ T ≤ N, T ≤ 15, N ≤ 20, and no member twice.
  - Settings: `window` from 40 to 6,720 slots, and `poolLimit` of at least 7, or no batch can open. `PAID` mode needs a price above 0 and a treasury whose account exists.
  - `reserveKey`: at most `batchCount * 7 - reservedKeys` keys.
- `lockSettings` also needs members, `PAID` mode and `poolLimit` of at least 7.
- `lockSettings` cannot be undone. Ask for confirmation.

### Browser

- Run all proofs in a Web Worker.
- The page needs the headers `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Set them on the server instead of using `reactCOIServiceWorker`.

## 7. Order of work

1. Backend: done, see section 5.
2. App: member key, worker and screens. Use mock data in the format of section 4, or a server on a local network.
3. Deploy both registries from this repository, after the conditions in "Package" are met. Put their addresses in the settings of the server and in the build of the app, and the block before them in `START_BLOCK`.
4. Both on a test network, which must support 32 state fields for each account.

Complete when, on a test network, 3 members with a threshold of 2 can deal and respond from their own browsers, and the result is correct. Also check that the app refuses a task with another committee, other points, or an unregistered request contract. `src/tests/Member.test.ts` has these cases.

## 8. Not tested yet

- Any real network: transaction sizes, speed and delay of archive nodes, and replaced blocks.
- The backend's jobs with real proofs. Its programs compile in every process, and real proofs of dealings are verified, but the whole flow only ran without proofs.
- Auro wallet with o1js 3.1.0 transactions, also when the app has already signed with the key of a new account.
- The app's own build (Next.js 14) with o1js 3.1.0.
- Browsers other than Chrome, slower computers, and phones.
- `CommitteeRegistryContract.create` and `reserveKey` in a browser.
