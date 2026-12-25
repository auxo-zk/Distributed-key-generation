import {
    AccountUpdate,
    DeployArgs,
    Field,
    Permissions,
    PublicKey,
    Reducer,
    SmartContract,
    State,
    Struct,
    TokenId,
    method,
    state,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import {
    fetchSingleActions,
    lockedPermissions,
    requireState,
} from '../libs/account.js';
import { ChunkHashes, MAX_GROUPS } from '../libs/vector.js';
import {
    Collection,
    EncryptionBatch,
    EncryptionBatchProof,
    Submission,
} from '../programs/Encryption.js';
import { closingMarker } from '../programs/Settlement.js';
import { SumProof, TotalProof, verifyTotal } from '../programs/Sum.js';
import {
    CommitteeStorage,
    ReservedKey,
    STATE_INDEX,
} from '../storages/CommitteeStorage.js';
import {
    CommitteeRoots,
    DecryptionResult,
    REQUEST_STATE_INDEX,
    RequestRecord,
    RequestStorage,
    RequestWitness,
    Tally,
} from '../storages/RequestStorage.js';

export {
    REQUESTER_STATE_INDEX,
    RequesterPhase,
    openingMarker,
    NextKey,
    RequesterContract,
    callerPermissions,
    deployRequester,
    fetchSubmissions,
    readResult,
};

/**
 * Positions in the state of a requester contract, for other contracts.
 * Request contracts must be created with TALLY as their `slot`.
 */
const REQUESTER_STATE_INDEX = { REQUEST_CONTRACT: 0, TALLY: 8 };

const RequesterPhase = {
    IDLE: Field(0),
    COLLECTING: Field(1),
    STOPPED: Field(2),
    PUBLISHED: Field(3),
};

/**
 * First action of a collection. Together with the closing marker, it fixes
 * which submissions belong to the collection: the network accepts any of the 5
 * latest action states as a precondition, so a state is not enough.
 * Collections never repeat, so neither do their markers.
 */
function openingMarker(collection: Field): Field[] {
    return [Field(0x09e2ed), collection];
}

/**
 * Proof that a key can be used, from the current state of the request contract
 * and its committee
 */
class NextKey extends Struct({
    committee: PublicKey,
    roots: CommitteeRoots,
    key: ReservedKey,
    // Record of the previous total, ignored if there is none
    recordsRoot: Field,
    record: RequestRecord,
    recordWitness: RequestWitness,
}) {
    /**
     * @param key Index of the next key
     * @param previousKey Index of the key of the previous total, if any
     */
    static create(
        committee: PublicKey,
        committeeStorage: CommitteeStorage,
        requestStorage: RequestStorage,
        key: number,
        previousKey?: number
    ): NextKey {
        let record =
            previousKey === undefined
                ? undefined
                : requestStorage.get(previousKey);
        return new NextKey({
            committee,
            roots: new CommitteeRoots({
                batchesRoot: committeeStorage.batchesRoot,
                reservationsRoot: committeeStorage.reservationsRoot,
            }),
            key: committeeStorage.getReservedKey(key),
            recordsRoot: requestStorage.root,
            record:
                record ??
                new RequestRecord({
                    request: Field(0),
                    tally: Field(0),
                    result: Field(0),
                }),
            recordWitness: requestStorage.getWitness(previousKey ?? 0),
        });
    }
}

/**
 * Collect encrypted vectors, and provide their total to a request contract.
 * Rules of the use case are in another contract, the caller, which should be
 * deployed with deployRequester. This contract handles one key at a time.
 */
class RequesterContract extends SmartContract {
    // Settings, never change
    @state(PublicKey) requestContract = State<PublicKey>();
    @state(PublicKey) caller = State<PublicKey>();
    // Groups with fewer entries are not decrypted, unless they have none
    @state(Field) minimumEntries = State<Field>();

    // Keys can only be used in increasing order, so never twice
    @state(Field) nextKey = State<Field>();
    // Hash of the current collection
    @state(Field) collection = State<Field>();
    @state(Field) phase = State<Field>();
    // Hash of the latest tally, read by the request contract
    @state(Field) tally = State<Field>();

    reducer = Reducer({ actionType: Submission });
    events = { started: Collection, published: Tally };

    /**
     * Use deployRequester instead, which also prepares the caller
     */
    async deploy(
        args?: DeployArgs & {
            requestContract: PublicKey;
            caller: PublicKey;
            minimumEntries: number;
        }
    ) {
        if (!args) throw new Error('Missing settings!');
        let { minimumEntries } = args;
        if (
            !Number.isInteger(minimumEntries) ||
            minimumEntries < 1 ||
            minimumEntries >= 2 ** 32
        )
            throw new Error('Invalid minimum number of entries!');
        await super.deploy(args);
        this.account.permissions.set(lockedPermissions());
        this.requestContract.set(args.requestContract);
        this.caller.set(args.caller);
        this.minimumEntries.set(Field(minimumEntries));
        this.nextKey.set(Field(0));
        this.collection.set(Field(0));
        this.phase.set(RequesterPhase.IDLE);
        this.tally.set(Field(0));
    }

    private requireCaller() {
        Utils.requireCaller(this.caller.getAndRequireEquals(), this);
    }

    private dispatchMarker(marker: Field[]) {
        let { body } = this.self;
        body.actions = AccountUpdate.Actions.pushEvent(body.actions, marker);
    }

    /**
     * Start to collect vectors for the next key. The previous total must be
     * decrypted or expired. A collection that is stopped but not published is
     * given up.
     * @param groups Number of groups in a vector
     */
    @method async useKey(groups: Field, next: NextKey) {
        this.requireCaller();
        let phase = this.phase.getAndRequireEquals();
        phase.assertNotEquals(
            RequesterPhase.COLLECTING,
            'Collection is not stopped'
        );
        groups.assertGreaterThan(Field(0), 'Incorrect number of groups');
        groups.assertLessThanOrEqual(
            Field(MAX_GROUPS),
            'Incorrect number of groups'
        );

        // The request contract has to read tallies from this contract
        let account = this.requestContract.getAndRequireEquals();
        let requester = this.address.toFields();
        let committee = next.committee.toFields();
        let { REQUESTER, SLOT, COMMITTEE, RECORDS_ROOT } = REQUEST_STATE_INDEX;
        requireState(account, {
            [REQUESTER]: requester[0],
            [REQUESTER + 1]: requester[1],
            [SLOT]: Field(REQUESTER_STATE_INDEX.TALLY),
            [COMMITTEE]: committee[0],
            [COMMITTEE + 1]: committee[1],
            [RECORDS_ROOT]: next.recordsRoot,
        });
        requireState(next.committee, {
            [STATE_INDEX.BATCHES_ROOT]: next.roots.batchesRoot,
            [STATE_INDEX.RESERVATIONS_ROOT]: next.roots.reservationsRoot,
        });
        let key = next.key.verify(next.roots, account);
        let nextKey = this.nextKey.getAndRequireEquals();
        key.assertGreaterThanOrEqual(nextKey, 'Key is already used');

        // The request contract only stores records of finished requests
        let isFinished = next.recordWitness
            .calculateRoot(next.record.hash())
            .equals(next.recordsRoot)
            .and(next.recordWitness.calculateIndex().equals(nextKey.sub(1)))
            .and(next.record.tally.equals(this.tally.getAndRequireEquals()));
        phase
            .equals(RequesterPhase.PUBLISHED)
            .and(isFinished.not())
            .assertFalse('Previous total is not finished');

        let collection = new Collection({
            account,
            key,
            publicKey: next.key.publicKey,
            groups,
        });
        let hash = collection.hash();
        this.nextKey.set(key.add(1));
        this.collection.set(hash);
        this.phase.set(RequesterPhase.COLLECTING);
        this.dispatchMarker(openingMarker(hash));
        this.emitEvent('started', collection);
    }

    /**
     * Queue encrypted entries. The caller has to check their contexts and
     * limits. No state changes, so users do not block each other.
     */
    @method async addEncryptions(
        batch: EncryptionBatch,
        proof: EncryptionBatchProof
    ) {
        this.requireCaller();
        this.phase.requireEquals(RequesterPhase.COLLECTING);
        batch.verify(this.collection.getAndRequireEquals(), proof);
        this.reducer.dispatch(batch.submission);
    }

    /**
     * Stop collecting. Nothing can be queued after the closing marker.
     */
    @method async stop() {
        this.requireCaller();
        this.phase.requireEquals(RequesterPhase.COLLECTING);
        this.phase.set(RequesterPhase.STOPPED);
        this.dispatchMarker(
            closingMarker(this.collection.getAndRequireEquals())
        );
    }

    /**
     * Provide the total to the request contract. Anyone can do it.
     * @param start Action state before the opening marker
     */
    @method async publishTotal(
        collection: Collection,
        start: Field,
        sumProof: SumProof,
        totalProof: TotalProof
    ) {
        this.phase.requireEquals(RequesterPhase.STOPPED);
        let hash = collection.hash();
        this.collection.requireEquals(hash);
        let total = verifyTotal(collection, sumProof, totalProof);
        this.minimumEntries.requireEquals(total.minimum);

        // All submissions between both markers
        total.start.assertEquals(
            Utils.updateActionState(start, [openingMarker(hash)]),
            'Incorrect start of the queue'
        );
        this.account.actionState.requireEquals(
            Utils.updateActionState(total.end, [closingMarker(hash)])
        );

        this.tally.set(total.tally.hash(collection.account));
        this.phase.set(RequesterPhase.PUBLISHED);
        this.emitEvent('published', total.tally);
    }
}

/**
 * Permissions of a caller that can never change. A caller can use others, but
 * `access` MUST be proof and `setPermissions` impossible. Otherwise, anyone or
 * the owner of its key can call the requester without following its rules.
 * With these permissions, plain payments to the caller are rejected.
 */
const callerPermissions = (): Permissions => ({
    ...lockedPermissions(),
    access: Permissions.proof(),
    send: Permissions.proof(),
});

/**
 * Deploy a requester, in the same transaction and after the caller. It creates
 * 2 accounts, and needs signatures with the keys of both contracts.
 * @param permissions Permissions of the caller
 */
async function deployRequester(
    requester: RequesterContract,
    caller: SmartContract,
    settings: { requestContract: PublicKey; minimumEntries: number },
    permissions = callerPermissions()
) {
    let isEqual = (a: Permissions['access'], b: Permissions['access']) =>
        (['constant', 'signatureNecessary', 'signatureSufficient'] as const)
            .map((e) => a[e].equals(b[e]).toBoolean())
            .every((e) => e);
    if (
        !isEqual(permissions.access, Permissions.proof()) ||
        !isEqual(permissions.setPermissions, Permissions.impossible())
    )
        throw new Error('Permissions of the caller are not safe!');
    await requester.deploy({ ...settings, caller: caller.address });

    // The caller check needs an account for the caller's token
    let update = AccountUpdate.create(
        requester.address,
        TokenId.derive(caller.address)
    );
    update.body.mayUseToken = AccountUpdate.MayUseToken.ParentsOwnToken;
    caller.self.approve(update);
    caller.account.permissions.set(permissions);
}

/**
 * Fetch the submissions of a collection, in order
 * @param collection Hash of the collection
 * @param from Any action state before the collection
 * @returns `start` is the action state before the opening marker, and `queue`
 * the one after it
 */
async function fetchSubmissions(
    address: PublicKey,
    collection: Field,
    from: Field = Reducer.initialActionState
): Promise<{
    start: Field;
    queue: Field;
    submissions: Submission[];
    isStopped: boolean;
}> {
    let actions = await fetchSingleActions(address, from);
    let find = (marker: Field[]) =>
        actions.findIndex((e) => e.join() === marker.join());
    let first = find(openingMarker(collection));
    if (first < 0) throw new Error('The collection is not started!');
    let last = find(closingMarker(collection));
    let start = actions
        .slice(0, first)
        .reduce((state, e) => Utils.updateActionState(state, [e]), from);
    return {
        start,
        queue: Utils.updateActionState(start, [actions[first]]),
        submissions: actions
            .slice(first + 1, last < 0 ? undefined : last)
            .map((e) => new Submission(Submission.fromFields(e))),
        isStopped: last >= 0,
    };
}

/**
 * Read the result of a requester's latest total, in a contract's method.
 * It must be read before the requester publishes another total.
 * @param requester Trusted address of the requester
 * @param account Address of its request contract
 * @returns Hashes of the result's chunks, see PackedValues
 */
function readResult(
    requester: PublicKey,
    account: PublicKey,
    tally: Tally,
    result: DecryptionResult
): ChunkHashes {
    let { REQUEST_CONTRACT, TALLY } = REQUESTER_STATE_INDEX;
    let address = account.toFields();
    requireState(requester, {
        [REQUEST_CONTRACT]: address[0],
        [REQUEST_CONTRACT + 1]: address[1],
        [TALLY]: tally.hash(account),
    });
    return result.verify(account, tally);
}
