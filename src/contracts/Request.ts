import {
    AccountUpdate,
    Field,
    Provable,
    PublicKey,
    Reducer,
    SmartContract,
    State,
    Struct,
    UInt32,
    method,
    state,
} from 'o1js';
import { OPEN_DELAY } from './Committee.js';
import {
    fetchSingleActions,
    initializeAccount,
    requireState,
    requireStateAt,
} from '../libs/account.js';
import { ChunkPoints, MAX_CHUNKS, PackedValues } from '../libs/vector.js';
import { DecryptionProof } from '../programs/Decryption.js';
import { Response, ResponseProof } from '../programs/Response.js';
import {
    ReservedKey,
    Committee,
    STATE_INDEX,
} from '../storages/CommitteeStorage.js';
import {
    CommitteeRoots,
    EmptyRequestTree,
    RequestRecord,
    RequestWitness,
    Tally,
} from '../storages/RequestStorage.js';

export {
    REQUEST_LIMITS,
    RequestPhase,
    initializeRequest,
    RequestContract,
    fetchResponses,
};

/**
 * Time is measured in slots of 90 seconds
 */
const REQUEST_LIMITS = {
    // Without new responses after a deadline, so the action state is stable
    QUIET_PERIOD: 80, // 2 hours
    EXPIRY: 28800, // 30 days
};

const RequestPhase = { IDLE: Field(0), OPEN: Field(1) };

/**
 * Set the initial state and permissions of a new request contract.
 * The order of values is the order of state declarations in RequestContract.
 */
function initializeRequest(
    update: AccountUpdate,
    config: {
        requester: PublicKey;
        slot: Field;
        committee: PublicKey;
        window: UInt32;
    }
) {
    initializeAccount(update, [
        ...config.requester.toFields(),
        config.slot,
        ...config.committee.toFields(),
        config.window.value,
        EmptyRequestTree().getRoot(),
    ]);
}

/**
 * Decrypt vectors of one requester with the keys of one committee.
 * Keys must be reserved for the address of this account, and each key can only
 * be used by one request.
 * Only `respond` can dispatch actions, exactly one each time.
 */
class RequestContract extends SmartContract {
    // Contract that provides tallies, and their position in its state
    @state(PublicKey) requester = State<PublicKey>();
    @state(Field) slot = State<Field>();
    @state(PublicKey) committee = State<PublicKey>();
    // Slots to respond before each deadline
    @state(UInt32) window = State<UInt32>();

    // Finished requests, indexed by keys
    @state(Field) recordsRoot = State<Field>();

    // Current request
    @state(Field) count = State<Field>();
    @state(Field) phase = State<Field>();
    @state(Tally) tally = State<Tally>();
    // Key tree of the batch, and the entry of the public key
    @state(Field) keyRoot = State<Field>();
    @state(Field) keyEntry = State<Field>();
    @state(Field) threshold = State<Field>();
    // The last slot that accepts responses
    @state(UInt32) deadline = State<UInt32>();
    // The last slot before the request can be given up
    @state(UInt32) expiry = State<UInt32>();

    reducer = Reducer({ actionType: Response });
    events = {
        opened: Struct({ request: Field, tally: Tally }),
        finalized: Struct({ record: RequestRecord, values: PackedValues }),
        expired: RequestRecord,
    };

    /**
     * Accounts must be created by the registry, which guarantees their
     * initial state and permissions
     */
    async deploy() {
        throw new Error('Use RequestRegistryContract.create() instead!');
    }

    /**
     * Require a window that starts within the next OPEN_DELAY slots
     * @returns The first and the last slot when it can start
     */
    private startWindow(deadline: UInt32) {
        let latest = deadline.sub(this.window.getAndRequireEquals());
        let earliest = latest.sub(OPEN_DELAY);
        this.currentSlot.requireBetween(earliest, latest);
        this.deadline.set(deadline);
        return { earliest, latest };
    }

    /**
     * Open a request for the tally provided by the requester
     * @param key Proof that the key is reserved for this account
     * @param committee Members of the key's batch
     * @param witness Empty record of the key
     * @param deadline The last slot of the window
     */
    @method async open(
        tally: Tally,
        roots: CommitteeRoots,
        key: ReservedKey,
        committee: Committee,
        witness: RequestWitness,
        deadline: UInt32
    ) {
        this.phase.requireEquals(RequestPhase.IDLE);
        requireStateAt(
            this.requester.getAndRequireEquals(),
            this.slot.getAndRequireEquals(),
            tally.hash(this.address)
        );
        tally.chunks.assertGreaterThan(Field(0), 'Invalid number of chunks');
        tally.chunks.assertLessThanOrEqual(
            Field(MAX_CHUNKS),
            'Invalid number of chunks'
        );

        requireState(this.committee.getAndRequireEquals(), {
            [STATE_INDEX.BATCHES_ROOT]: roots.batchesRoot,
            [STATE_INDEX.RESERVATIONS_ROOT]: roots.reservationsRoot,
        });
        key.verify(roots, this.address).assertEquals(
            tally.key,
            'Incorrect key'
        );
        committee
            .hash()
            .assertEquals(key.batch.committeeHash, 'Incorrect committee');

        witness.calculateIndex().assertEquals(tally.key);
        witness
            .calculateRoot(Field(0))
            .assertEquals(
                this.recordsRoot.getAndRequireEquals(),
                'Key is already used'
            );

        let request = this.count.getAndRequireEquals().add(1);
        let { latest } = this.startWindow(deadline);
        this.count.set(request);
        this.phase.set(RequestPhase.OPEN);
        this.tally.set(tally);
        this.keyRoot.set(key.batch.keyRoot);
        this.keyEntry.set(key.keyWitness.calculateIndex());
        this.threshold.set(committee.T);
        this.expiry.set(latest.add(REQUEST_LIMITS.EXPIRY));
        this.emitEvent('opened', { request, tally });
    }

    /**
     * Submit the partial decryptions of a chunk by a member. They are
     * authenticated by the proof, so anyone can relay them. No state changes,
     * so members do not block each other.
     */
    @method async respond(points: ChunkPoints, proof: ResponseProof) {
        this.phase.requireEquals(RequestPhase.OPEN);
        this.currentSlot.requireBetween(
            UInt32.zero,
            this.deadline.getAndRequireEquals()
        );
        proof.verify();
        let input = proof.publicInput;
        let tally = this.tally.getAndRequireEquals();
        input.tally.assertEquals(tally.hash(this.address), 'Incorrect tally');
        input.encryptedR.assertEquals(tally.encryptedR, 'Incorrect points');
        input.keyRoot.assertEquals(
            this.keyRoot.getAndRequireEquals(),
            'Incorrect key'
        );
        input.keyEntry.assertEquals(
            this.keyEntry.getAndRequireEquals(),
            'Incorrect key'
        );
        points.hash().assertEquals(proof.publicOutput, 'Incorrect response');
        this.reducer.dispatch(
            new Response({
                request: this.count.getAndRequireEquals(),
                member: input.member,
                chunk: input.chunk,
                points: points.points,
            })
        );
    }

    /**
     * Start another window if members did not respond in time.
     * Earlier responses are still valid.
     */
    @method async extend(deadline: UInt32) {
        this.phase.requireEquals(RequestPhase.OPEN);
        let quietPeriodEnd = this.deadline
            .getAndRequireEquals()
            .add(REQUEST_LIMITS.QUIET_PERIOD);
        let { earliest } = this.startWindow(deadline);
        earliest.assertGreaterThan(
            quietPeriodEnd,
            'The quiet period is not over'
        );
    }

    /**
     * Store the record of the current request, and become idle
     */
    private finish(result: Field, witness: RequestWitness): RequestRecord {
        this.phase.requireEquals(RequestPhase.OPEN);
        let tally = this.tally.getAndRequireEquals();
        witness.calculateIndex().assertEquals(tally.key);
        this.recordsRoot.requireEquals(witness.calculateRoot(Field(0)));
        let record = new RequestRecord({
            request: this.count.getAndRequireEquals(),
            tally: tally.hash(this.address),
            result,
        });
        this.recordsRoot.set(witness.calculateRoot(record.hash()));
        this.phase.set(RequestPhase.IDLE);
        return record;
    }

    /**
     * Publish the result. Any responses of enough members give the same one,
     * so it does not matter which responses are used.
     */
    @method async finalize(
        proof: DecryptionProof,
        values: PackedValues,
        witness: RequestWitness
    ) {
        proof.verify();
        let output = proof.publicOutput;
        let tally = this.tally.getAndRequireEquals();
        output.request.assertEquals(
            this.count.getAndRequireEquals(),
            'Incorrect request'
        );
        output.threshold.assertEquals(
            this.threshold.getAndRequireEquals(),
            'Incorrect threshold'
        );
        output.chunks.assertEquals(tally.chunks, 'Missing chunks');
        output.encrypted
            .hash()
            .assertEquals(tally.encryptedM, 'Incorrect tally');
        // Any of the latest 5 action states, see REQUEST_LIMITS.QUIET_PERIOD
        this.account.actionState.requireEquals(output.actionState);

        let isUsed = output.encrypted.hashes.map((_, i) =>
            Provable.if(
                tally.chunks.greaterThan(Field(i)),
                Field(1),
                Field(0)
            ).equals(1)
        );
        let result = output.values.hash();
        values
            .hashChunks(isUsed)
            .hash()
            .assertEquals(result, 'Incorrect values');
        let record = this.finish(result, witness);
        this.emitEvent('finalized', { record, values });
    }

    /**
     * Give up a request that members did not answer. Its key stays used,
     * because some partial decryptions can already be public.
     */
    @method async expire(witness: RequestWitness) {
        this.currentSlot.requireBetween(
            this.expiry.getAndRequireEquals().add(1),
            UInt32.MAXINT()
        );
        this.emitEvent('expired', this.finish(Field(0), witness));
    }
}

/**
 * Fetch all responses to a request contract, in order
 * @param start Action state to start from, the initial one by default
 */
async function fetchResponses(
    address: PublicKey,
    start: Field = Reducer.initialActionState
): Promise<{ start: Field; actions: Field[][] }> {
    return { start, actions: await fetchSingleActions(address, start) };
}
