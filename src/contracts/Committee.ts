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
    UInt64,
    method,
    state,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { BATCH_SIZE } from '../constants.js';
import { fetchSingleActions, initializeAccount } from '../libs/account.js';
import {
    Dealing,
    DealingProof,
    calculateSessionId,
} from '../programs/Dealing.js';
import { SettlementProof, closingMarker } from '../programs/Settlement.js';
import {
    BatchRecord,
    BatchWitness,
    ReservationRecord,
    ReservationWitness,
    Committee,
} from '../storages/CommitteeStorage.js';
import { EmptyRecordTree } from '../storages/SharedStorage.js';

export {
    WINDOW_LIMITS,
    OPEN_DELAY,
    Phase,
    ReserveMode,
    CommitteeSettings,
    initializeCommittee,
    CommitteeContract,
    fetchBatchActions,
};

/**
 * Time is measured in slots of 90 seconds
 */
const WINDOW_LIMITS = {
    MIN: 40, // 1 hour
    MAX: 6720, // 7 days
};

/**
 * Slots that a transaction opening a batch can wait before being included
 */
const OPEN_DELAY = 20;

const Phase = {
    IDLE: Field(0),
    OPEN: Field(1),
    CLOSED: Field(2),
};

const ReserveMode = {
    OWNER: Field(0), // The owner approves reservations
    PAID: Field(1), // Anyone can pay for reservations
};

class CommitteeSettings extends Struct({
    window: UInt32,
    poolLimit: UInt32,
    reserveMode: Field,
    price: UInt64,
    treasury: PublicKey,
}) {
    assertValid() {
        this.window.assertGreaterThanOrEqual(UInt32.from(WINDOW_LIMITS.MIN));
        this.window.assertLessThanOrEqual(UInt32.from(WINDOW_LIMITS.MAX));
        this.reserveMode.assertBool('Invalid reserve mode');
        // Paid reservations can not be free, and must have a recipient
        let isPaid = this.reserveMode.equals(ReserveMode.PAID);
        isPaid
            .and(
                this.price
                    .equals(UInt64.zero)
                    .or(this.treasury.equals(PublicKey.empty()))
            )
            .assertFalse('Invalid price or treasury');
    }
}

/**
 * Set the initial state and permissions of a new committee contract.
 * The order of values is the order of state declarations in CommitteeContract.
 */
function initializeCommittee(
    update: AccountUpdate,
    owner: PublicKey,
    settings: CommitteeSettings
) {
    let emptyRoot = EmptyRecordTree().getRoot();
    initializeAccount(update, [
        ...owner.toFields(),
        ...CommitteeSettings.toFields(settings),
        Field(0), // committeeHash
        Phase.IDLE,
        Field(0), // session
        Field(0), // deadline
        Reducer.initialActionState, // cursor
        Field(0), // batchCount
        emptyRoot, // batchesRoot
        Field(0), // reservedKeys
        Field(0), // reservationCount
        emptyRoot, // reservationsRoot
    ]);
}

/**
 * Generate keys of one committee.
 * Only `deal` and `close` can dispatch actions, exactly one each time.
 */
class CommitteeContract extends SmartContract {
    // Empty if settings are locked
    @state(PublicKey) owner = State<PublicKey>();
    @state(CommitteeSettings) settings = State<CommitteeSettings>();
    // Hash of the committee, zero if it was never set
    @state(Field) committeeHash = State<Field>();

    // Current batch
    @state(Field) phase = State<Field>();
    @state(Field) session = State<Field>();
    // The last slot that accepts dealings
    @state(UInt32) deadline = State<UInt32>();
    // Action state after the latest settled batch
    @state(Field) cursor = State<Field>();

    // Finished batches
    @state(UInt32) batchCount = State<UInt32>();
    @state(Field) batchesRoot = State<Field>();

    // Reserved keys
    @state(UInt32) reservedKeys = State<UInt32>();
    @state(UInt32) reservationCount = State<UInt32>();
    @state(Field) reservationsRoot = State<Field>();

    reducer = Reducer({ actionType: Dealing });
    events = {
        opened: Field,
        finalized: BatchRecord,
        aborted: Field,
        reserved: ReservationRecord,
    };

    /**
     * Accounts must be created by the registry, which guarantees their
     * initial state and permissions
     */
    async deploy() {
        throw new Error('Use CommitteeRegistryContract.create() instead!');
    }

    private requireOwner() {
        let owner = this.owner.getAndRequireEquals();
        owner.equals(PublicKey.empty()).assertFalse('Settings are locked');
        AccountUpdate.createSigned(owner);
    }

    private getSessionId(): Field {
        return calculateSessionId(
            this.address,
            this.session.getAndRequireEquals(),
            this.tokenId
        );
    }

    /**
     * Replace the members and the threshold for the next batches
     */
    @method async setCommittee(committee: Committee) {
        this.requireOwner();
        this.phase.requireEquals(Phase.IDLE);
        // An invalid committee could never be settled
        let { members } = committee.assertValid();
        committee.assertDistinct(members);
        this.committeeHash.set(committee.hash());
    }

    @method async setSettings(settings: CommitteeSettings) {
        this.requireOwner();
        this.phase.requireEquals(Phase.IDLE);
        settings.assertValid();
        this.settings.set(settings);
    }

    @method async setOwner(owner: PublicKey) {
        this.requireOwner();
        owner.equals(PublicKey.empty()).assertFalse('Invalid owner');
        this.owner.set(owner);
    }

    /**
     * Permanently remove the owner, so the members and settings never change
     */
    @method async lockSettings() {
        this.requireOwner();
        this.phase.requireEquals(Phase.IDLE);
        this.committeeHash
            .getAndRequireEquals()
            .assertNotEquals(0, 'Committee is not set');
        let settings = this.settings.getAndRequireEquals();
        settings.assertValid();
        settings.reserveMode.assertEquals(ReserveMode.PAID);
        settings.poolLimit.assertGreaterThanOrEqual(UInt32.from(BATCH_SIZE));
        this.owner.set(PublicKey.empty());
    }

    /**
     * Open a batch if the pool of unreserved keys has enough space
     * @param deadline The last slot of the window, which must start within
     * the next OPEN_DELAY slots
     */
    @method async open(deadline: UInt32) {
        this.phase.requireEquals(Phase.IDLE);
        this.committeeHash
            .getAndRequireEquals()
            .assertNotEquals(0, 'Committee is not set');
        let { window, poolLimit } = this.settings.getAndRequireEquals();
        this.batchCount
            .getAndRequireEquals()
            .value.add(1)
            .mul(BATCH_SIZE)
            .assertLessThanOrEqual(
                this.reservedKeys
                    .getAndRequireEquals()
                    .value.add(poolLimit.value),
                'Too many unreserved keys'
            );
        let latest = deadline.sub(window);
        this.currentSlot.requireBetween(latest.sub(OPEN_DELAY), latest);

        let session = this.session.getAndRequireEquals().add(1);
        this.session.set(session);
        this.deadline.set(deadline);
        this.phase.set(Phase.OPEN);
        this.emitEvent('opened', session);
    }

    /**
     * Submit a dealing. It is authenticated by its proof, so anyone can relay
     * it. No state changes, so members do not block each other.
     */
    @method async deal(dealing: Dealing, proof: DealingProof) {
        this.phase.requireEquals(Phase.OPEN);
        this.currentSlot.requireBetween(
            UInt32.zero,
            this.deadline.getAndRequireEquals()
        );
        proof.verify();
        dealing.session.assertEquals(this.getSessionId(), 'Incorrect session');
        dealing.committeeHash.assertEquals(
            this.committeeHash.getAndRequireEquals(),
            'Incorrect committee'
        );
        proof.publicInput.session.assertEquals(dealing.session);
        proof.publicInput.committeeHash.assertEquals(dealing.committeeHash);
        proof.publicInput.dealer.assertEquals(dealing.dealer);
        proof.publicOutput.assertEquals(dealing.hash(), 'Incorrect dealing');
        this.reducer.dispatch(dealing);
    }

    /**
     * Stop accepting dealings after the deadline
     */
    @method async close() {
        this.phase.requireEquals(Phase.OPEN);
        this.currentSlot.requireBetween(
            this.deadline.getAndRequireEquals().add(1),
            UInt32.MAXINT()
        );
        this.phase.set(Phase.CLOSED);
        let { body } = this.self;
        body.actions = AccountUpdate.Actions.pushEvent(
            body.actions,
            closingMarker(this.getSessionId())
        );
    }

    /**
     * Verify that a proof covers all actions of the closed batch
     */
    private settle(proof: SettlementProof) {
        proof.verify();
        let { session, committeeHash, start, end } = proof.publicOutput;
        this.phase.requireEquals(Phase.CLOSED);
        session.assertEquals(this.getSessionId(), 'Incorrect session');
        this.committeeHash.requireEquals(committeeHash);
        this.cursor.requireEquals(start);
        let actionState = Utils.updateActionState(end, [
            closingMarker(session),
        ]);
        this.account.actionState.requireEquals(actionState);
        this.cursor.set(actionState);
        this.phase.set(Phase.IDLE);
    }

    /**
     * Store the keys of a batch with enough dealers
     */
    @method async finalize(proof: SettlementProof, witness: BatchWitness) {
        this.settle(proof);
        let { session, committeeHash, dealers, keyRoot, isSuccessful } =
            proof.publicOutput;
        isSuccessful.assertTrue('Not enough dealers');

        let batchCount = this.batchCount.getAndRequireEquals();
        witness.calculateIndex().assertEquals(batchCount.value);
        this.batchesRoot.requireEquals(witness.calculateRoot(Field(0)));
        let record = new BatchRecord({
            session,
            committeeHash,
            dealers,
            keyRoot,
        });
        this.batchesRoot.set(witness.calculateRoot(record.hash()));
        this.batchCount.set(batchCount.add(1));
        this.emitEvent('finalized', record);
    }

    /**
     * Discard a batch without enough dealers
     */
    @method async abort(proof: SettlementProof) {
        this.settle(proof);
        proof.publicOutput.isSuccessful.assertFalse('Enough dealers');
        this.emitEvent('aborted', proof.publicOutput.session);
    }

    /**
     * Reserve the next public keys of the pool for a customer.
     * In PAID mode, the sender pays the price to the treasury, whose account
     * must exist. In OWNER mode, the owner signs instead.
     * @param customer Request contract that will use the keys
     * @param count Number of keys
     */
    @method async reserveKey(
        customer: PublicKey,
        count: UInt32,
        witness: ReservationWitness
    ) {
        let { reserveMode, price, treasury } =
            this.settings.getAndRequireEquals();
        let isPaid = reserveMode.equals(ReserveMode.PAID);
        let owner = this.owner.getAndRequireEquals();
        // Only paid reservations are possible without an owner
        isPaid
            .or(owner.equals(PublicKey.empty()).not())
            .assertTrue('Settings are locked');
        let signer = Provable.if(
            isPaid,
            PublicKey,
            this.sender.getUnconstrained(),
            owner
        );
        let total = price.mul(count.toUInt64());
        AccountUpdate.createSigned(signer).send({
            to: Provable.if(isPaid, PublicKey, treasury, signer),
            amount: Provable.if(isPaid, UInt64, total, UInt64.zero),
        });

        customer.equals(PublicKey.empty()).assertFalse('Invalid customer');
        count.assertGreaterThan(UInt32.zero, 'Invalid number of keys');
        let firstKey = this.reservedKeys.getAndRequireEquals();
        let reservedKeys = firstKey.add(count);
        reservedKeys.value.assertLessThanOrEqual(
            this.batchCount.getAndRequireEquals().value.mul(BATCH_SIZE),
            'Not enough keys'
        );

        let index = this.reservationCount.getAndRequireEquals();
        witness.calculateIndex().assertEquals(index.value);
        this.reservationsRoot.requireEquals(witness.calculateRoot(Field(0)));
        let record = new ReservationRecord({ customer, firstKey, count });
        this.reservationsRoot.set(witness.calculateRoot(record.hash()));
        this.reservationCount.set(index.add(1));
        this.reservedKeys.set(reservedKeys);
        this.emitEvent('reserved', record);
    }
}

/**
 * Fetch the actions of a closed batch, without its closing marker
 * @param cursor Action state after the previous batch
 */
async function fetchBatchActions(
    address: PublicKey,
    cursor: Field,
    session: Field
): Promise<Field[][]> {
    let actions = await fetchSingleActions(address, cursor);
    let marker = closingMarker(session).join();
    let end = actions.findIndex((e) => e.join() === marker);
    if (end < 0) throw new Error('The batch is not closed!');
    return actions.slice(0, end);
}
