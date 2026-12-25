import {
    AccountUpdate,
    Bool,
    DeployArgs,
    Field,
    Poseidon,
    PublicKey,
    SmartContract,
    State,
    Struct,
    UInt32,
    VerificationKey,
    method,
    state,
} from 'o1js';
import { WINDOW_LIMITS } from './Committee.js';
import { initializeRequest } from './Request.js';
import { REQUEST_VERIFICATION_KEY } from './verification-keys/request.js';
import { registryPermissions } from '../libs/account.js';
import {
    CommitteeWitness,
    requireRegistered,
} from '../storages/RegistryStorage.js';
import { EmptyRecordTree } from '../storages/SharedStorage.js';

export {
    getRequestVerificationKey,
    RequestContractRecord,
    RequestContractConfig,
    RequestRegistryContract,
};

/**
 * Verification key that every registered request contract has
 */
const getRequestVerificationKey = () =>
    new VerificationKey({
        data: REQUEST_VERIFICATION_KEY.data,
        hash: Field(REQUEST_VERIFICATION_KEY.hash),
    });

class RequestContractRecord extends Struct({
    index: Field,
    address: PublicKey,
}) {
    static calculateLeaf(address: PublicKey): Field {
        return Poseidon.hashWithPrefix(
            'dkg-request-contract',
            address.toFields()
        );
    }
}

/**
 * Settings of a request contract, which can never change
 */
class RequestContractConfig extends Struct({
    requester: PublicKey,
    // Position of tallies in the state of the requester
    slot: Field,
    committee: PublicKey,
    window: UInt32,
}) {
    assertValid() {
        this.requester
            .equals(PublicKey.empty())
            .assertFalse('Invalid requester');
        this.slot.assertLessThan(Field(32), 'Invalid state position');
        this.window.assertGreaterThanOrEqual(
            UInt32.from(WINDOW_LIMITS.MIN),
            'Window is too short'
        );
        this.window.assertLessThanOrEqual(
            UInt32.from(WINDOW_LIMITS.MAX),
            'Window is too long'
        );
    }
}

/**
 * Create request contracts with the approved code, state and permissions, for
 * committees of one registry. It has no owner, like the committee registry.
 */
class RequestRegistryContract extends SmartContract {
    // Records of all request contracts
    @state(Field) root = State<Field>();
    @state(Field) count = State<Field>();
    // Never changes
    @state(PublicKey) committeeRegistry = State<PublicKey>();

    events = { created: RequestContractRecord };

    async deploy(args?: DeployArgs & { committeeRegistry: PublicKey }) {
        if (!args) throw new Error('Missing the committee registry!');
        await super.deploy(args);
        this.account.permissions.set(registryPermissions());
        this.root.set(EmptyRecordTree().getRoot());
        this.count.set(Field(0));
        this.committeeRegistry.set(args.committeeRegistry);
    }

    /**
     * Create a request contract. Anyone can do it, but only the requester can
     * provide tallies.
     * The transaction must pay the account creation fee, and be signed with
     * the key of the new account.
     * @param address New account
     * @param verificationKey Approved verification key
     * @param registryRoot Root of the committee registry
     */
    @method async create(
        address: PublicKey,
        config: RequestContractConfig,
        verificationKey: VerificationKey,
        registryRoot: Field,
        committeeWitness: CommitteeWitness,
        witness: CommitteeWitness
    ) {
        verificationKey.hash.assertEquals(
            Field(REQUEST_VERIFICATION_KEY.hash),
            'Incorrect verification key'
        );
        config.assertValid();
        // Checked only once: committees are never removed from their registry
        requireRegistered(
            this.committeeRegistry.getAndRequireEquals(),
            registryRoot,
            config.committee,
            committeeWitness
        );

        let update = AccountUpdate.createSigned(address);
        // An existing account could have a prepared state or actions
        update.account.isNew.requireEquals(Bool(true));
        update.account.verificationKey.set(verificationKey);
        initializeRequest(update, config);

        let index = this.count.getAndRequireEquals();
        witness.calculateIndex().assertEquals(index);
        this.root.requireEquals(witness.calculateRoot(Field(0)));
        this.root.set(
            witness.calculateRoot(RequestContractRecord.calculateLeaf(address))
        );
        this.count.set(index.add(1));
        this.emitEvent(
            'created',
            new RequestContractRecord({ index, address })
        );
    }
}
