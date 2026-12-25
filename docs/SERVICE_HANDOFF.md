# DKG service and committee app: handoff

For the agents that build the new DKG backend and update the committee app (`frontend-committee-auxo`). This document defines what they share. Both use `@auxo-dev/dkg` 1.0.0 with o1js 3.1.0. That version is not on npm yet: see "Package" below.

**Status:** the member functions are tested in Chrome 159 with real proofs, for the largest committee (20 members, threshold 15) and the largest vector (1,008 values). Nothing has run on a real network yet. The HTTP API below is a proposal: nothing implements it yet.

## 1. Overview

A committee generates keys in batches of 7, then decrypts totals that were encrypted with them.

| Step | Who | Contract method |
|---|---|---|
| Create a committee contract, set its members | Owner | `CommitteeRegistryContract.create`, `CommitteeContract.setCommittee` |
| Open a batch | Server | `CommitteeContract.open` |
| **Deal** | At least T members | `CommitteeContract.deal` |
| Close the batch and store its keys | Server | `close`, then `finalize` or `abort` |
| Reserve keys for a request contract | Owner, or anyone who pays | `CommitteeContract.reserveKey` |
| Open a request for a total | Server | `RequestContract.open` |
| **Respond**, once for each chunk | At least T members for every chunk | `RequestContract.respond` |
| Decrypt and publish the result | Server | `RequestContract.finalize` |

Members only act in the two bold steps. They create a proof in the browser, and the server sends the transaction and pays its fee.

What differs from the old version:

- A member acts once for each batch, not in two rounds for each key.
- A member keeps **one** secret, the member key. Shares are recalculated from it and public dealings.
- There are no rollup, storage or process trees to synchronise, and no `/storages` or `/method-inputs` endpoints.

### Package

Until 1.0.0 is published, install the local package file. It is not in git, so it only exists on the computer where it was built:

```json
"dependencies": {
    "@auxo-dev/dkg": "file:../Distributed-key-generation/pkg/auxo-dev-dkg-1.0.0-local.1.tgz",
    "o1js": "3.1.0"
}
```

To build it: `npm run build:publish`, then `npm pack --ignore-scripts --pack-destination pkg`. Give every new build a new file name (`local.2`), because npm keeps the old content for a known name.

- **Use exactly o1js 3.1.0 and auxo-libs 2.2.0**, the versions of the package. `npm ls o1js` must show only one version: two copies in one process cause errors.
- **Do not wait for the next auxo-libs version.** It only moves internal helpers. Do not import small helpers such as `range`, `sum` or `lengthMask` from `@auxo-dev/dkg`: they are exported by accident, and `lengthMask` will move.
- **Do not deploy the registries, not even on a test network, before that auxo-libs version is in use here** and the real-proof tests have passed. The approved verification keys are part of the registries, so a changed key would need new ones.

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
| `INCORRECT_SHARE` | The dealings do not give this member's share | Warn about the server. **Never retry automatically** |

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
| `GET /requests/:address` | `RequestInfo` of the current or latest request |
| `GET /requests/:address/task?position=<n>` | `RequestTaskJSON`, or 404 if no request is open |
| `GET /requests/:address/results/:key` | `{ key, values: string[] }` |
| `GET /submissions/:id` | `SubmissionInfo` |
| `GET /committees/next-witness` | Witness for `CommitteeRegistryContract.create` |
| `GET /committees/:address/next-reservation-witness` | Witness for `reserveKey` |

### Writing

| Endpoint | Body | Returns |
|---|---|---|
| `POST /committees/:address/dealings` | `DealingSubmissionJSON`, 76 KB | 202 and `{ id }` |
| `POST /requests/:address/responses` | `ResponseSubmissionJSON`, 42 KB | 202 and `{ id }` |
| `PUT /committees/:address/members` | `{ committee }` | 204 |

`PUT .../members` is needed because the network only stores the hash of a committee. The app calls it after `setCommittee` is included. The server accepts it only if `Committee.hash()` equals the current `committeeHash` on the network, or that of a finished batch in a `finalized` event, so it needs no login. Earlier batches matter because anyone can open a batch, so a committee can generate keys and be replaced before the server receives its members. The server does not open batches of a committee whose members it does not know. It has no names, because nothing could verify them: the app can keep its own labels on the device.

The two witnesses are only correct until the next `create` or `reserveKey` is included, by anyone. If that happens first, the transaction fails: fetch a new witness, prove and sign again. Fetch the witness just before proving, and do not reuse it.

### Types

`BatchTaskJSON`, `RequestTaskJSON`, `DealingSubmissionJSON` and `ResponseSubmissionJSON` are exported by the package. Always use the `toJSON` and `fromJSON` of their classes. The largest `RequestTaskJSON` is 0.9 MB, so compress responses.

```ts
type CommitteeInfo = {
    address: string;
    owner: string | null; // null: settings are locked
    threshold: number;
    members: { position: number; publicKey: string }[]; // current, see RequestInfo
    settings: { window: number; poolLimit: number; reserveMode: 'OWNER' | 'PAID'; price: string; treasury: string };
    batchCount: number;
    reservedKeys: number;
    batch: { phase: 'IDLE' | 'OPEN' | 'CLOSED'; session: string; deadline: number; dealers: number[] };
};
type KeyInfo = { index: number; publicKey: string; customer: string | null };
type RequestInfo = {
    address: string;
    committee: string;
    key: number;
    members: { position: number; publicKey: string }[]; // committee that generated the key
    status: 'OPEN' | 'FINALIZED' | 'EXPIRED';
    threshold: number;
    chunks: number;
    availableFrom: number; // slot, see TOO_EARLY
    deadline: number; // slot
    responses: { position: number; chunks: number[] }[]; // included on the network
};
type SubmissionInfo = { id: string; status: 'CHECKING' | 'SENT' | 'INCLUDED' | 'REJECTED'; transaction?: string; error?: string };
```

- The owner can replace a committee between batches, but only the members who generated a key can respond for it. Take the `position` for `GET /requests/:address/task` from `RequestInfo.members`, never from `CommitteeInfo.members`. The same member can have different positions in both.
- `publicKey` is a base58 `PublicKey`. Convert it with `toGroup()` for `Committee.fromKeys`.
- Deadlines are Mina slots of 90 seconds since genesis, not timestamps.
- `availableFrom` is `expiry - REQUEST_LIMITS.EXPIRY + CONFIRMATION_DELAY`, using `expiry` from the request contract.

## 5. Backend

**Build a separate service**, not a change inside `auxo-server`. That server also runs the funding platform on o1js 0.18, and one process cannot safely use both versions. Its Bull queues, Mongo setup, `QueryService` and worker process are good starting points.

### Checking submissions

Everyone can call the two `POST` endpoints, and the server pays for the transactions. Check in this order, and stop at the first failure:

1. The body is small enough and parses with `fromJSON`. The address in the body equals the one in the URL.
2. The batch or request is open, and nothing from the same member (and chunk) is included or in progress.
3. The values match the network. Dealing: `session`, `committeeHash`, and `proof.publicOutput` equals `dealing.hash()`. Response: `tally`, `encryptedR`, `keyRoot`, `keyEntry`, and `proof.publicOutput` equals `points.hash()`. The contract methods list every condition.
4. The proof is valid: `verify(proof, verificationKey)` takes about 1 s.

Only then build and send the transaction. Limit requests by IP address before step 4.

A member can also submit directly to the network, so always read dealings and responses from actions, never from submissions.

### Data to keep

| Data | Source |
|---|---|
| `RegistryStorage` of committees | `created` events of the committee registry |
| `RegistryStorage(RequestContractRecord.calculateLeaf)` | `created` events of the request registry |
| `CommitteeStorage`: batches, reservations | `finalized` and `reserved` events of each committee contract |
| `RequestStorage`: finished requests | `finalized` and `expired` events of each request contract |
| Members of each committee, by hash | `PUT .../members`. Keep old ones: earlier keys belong to them |
| `KeyTree` and counted dealings of each batch | Result of `proveSettlement`, and `getCountedDealings` |

`fetchEvents` returns the newest event first. Compare the root of each storage with the network after every update.

If the server loses the dealings of a batch, they can be recovered from an archive node. Without them, members cannot respond.

### Jobs

| Job | When | How |
|---|---|---|
| Open a batch | Idle, and the pool has space for 7 keys | `open(deadline)` |
| Close it | After the deadline | `close()` |
| Settle it | Closed | `fetchBatchActions` → `proveSettlement` → `finalize`, or `abort` without `keys` |
| Publish a total | The collection is stopped | `fetchSubmissions` → `proveSum`, `proveTotal` → `publishTotal` |
| Open a request | The requester published a tally | `RequestContract.open` |
| Decrypt | Every chunk has responses from T members, not always the same ones | `fetchResponses` → `proveDecryption` → `finalize` |
| Extend | Not enough responses after the quiet period | `extend(deadline)` |
| Expire | More than 30 days after opening | `expire(witness)` |

- Decryption can start before the deadline. `finalize` fails if 5 or more responses were added after `fetchResponses`, so if that happens, fetch and prove again. After the deadline none can be added until `extend`, which needs 2 quiet hours first.
- `proveDecryption` needs the largest possible value of a total (`search.max`). It depends on the use case, so make it a setting of each request contract.
- `start` for `proveSettlement` and `fetchBatchActions` is the contract's `cursor`, read before `finalize`.
- `src/scripts/fullRun.ts` runs every step from start to end. The helpers in `src/tests/helpers/member.ts` show how to build both tasks.
- Users' encryptions go through the contract of each use case, so they are not part of this service.

### Resources

- Call `setBackend('native')` before anything else. WebAssembly does not have enough memory for all programs.
- o1js cannot create proofs at the same time in one process. Use one process for each kind of job.
- The largest decryption takes 28 minutes in one process, and 19 minutes with 3 extra processes, using about 2 GB each. See the `run` parameter of `proveDecryption`. For now, copy `combinationPool.ts` and `combinationWorker.ts` from `src/scripts/`, which are not part of the package. The next auxo-libs version will have a shared pool.
- Use one fee payer for each process that sends transactions, to avoid nonce conflicts.

## 6. Committee app

### Screens

| Screen | Content |
|---|---|
| Committees | List, details and members. Create a committee |
| My tasks | Open batches and requests of the member, their deadline, and whether the member has already submitted. Find requests with `GET /requests?member=`, so former members see them too |
| Deal | One button, progress, then the status of the submission |
| Respond | One button for all chunks. Continue with the missing chunks after a reload |
| Keys and requests | Read only: keys, reservations, requests, results |
| Member key | Create, back up, restore |

Remove: both contribution rounds, the encryption and task pages (they belong to use cases), and every function in `src/libs/AppWorker/zkFunction.ts` that uses the old contracts.

### Member key

- Create it with `PrivateKey.random()`. It is **not** the key of the wallet, and must not be used for anything else.
- Give the public key, `key.toPublicKey().toBase58()`, to the owner of the committee.
- Store it encrypted with a password (for example PBKDF2 and AES-GCM of WebCrypto). The current app stores secrets unencrypted in `localStorage`, and prints uploaded ones with `console.log` in `KeysContributionAction.tsx`: remove both.
- **Require a downloaded, encrypted backup before the public key is shown.** A lost key cannot be recovered, and that member can no longer respond for any earlier batch. If more than N - T members lose theirs, those keys are lost.
- Decrypt it only inside the worker, when it is needed.

### Owner transactions

`create`, `setCommittee`, `setSettings`, `setOwner`, `lockSettings` and `reserveKey` in `OWNER` mode need the owner's signature. Create and prove them in the browser, and let the wallet sign. **Do not sign a transaction that the server built.**

For methods of `CommitteeContract`, compile `DealingProgram`, `FoldProgram`, `SettlementProgram` and `CommitteeContract`, in this order. In Chrome this takes 80 s without cache, then 5 s for `setCommittee`. It uses several GB of memory, so do it in its own worker and only when needed.

- `create` also needs a signature with the new account's key: `PrivateKey.random()`, not needed afterwards.
- `lockSettings` cannot be undone. Ask for confirmation.

### Browser

- Run all proofs in a Web Worker.
- The page needs the headers `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Set them on the server instead of using `reactCOIServiceWorker`.

## 7. Order of work

1. Backend: storages, reading endpoints, then submissions, then jobs.
2. App, at the same time: member key, worker and screens, with mock data in the format of section 4.
3. Both on a test network.

Complete when, on a test network, 3 members with a threshold of 2 can deal and respond from their own browsers, and the result is correct. Also check that the app refuses a task with another committee, other points, or an unregistered request contract. `src/tests/Member.test.ts` has these cases.

## 8. Not tested yet

- Any real network: transaction sizes, speed of archive nodes, and replaced blocks.
- Auro wallet with o1js 3.1.0 transactions.
- Browsers other than Chrome, slower computers, and phones.
- `CommitteeRegistryContract.create` and `reserveKey` in a browser.
