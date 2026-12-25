import {
    AccountUpdate,
    Bool,
    DeployArgs,
    Field,
    PublicKey,
    SmartContract,
    State,
    VerificationKey,
    method,
    state,
} from 'o1js';
import { CommitteeSettings, initializeCommittee } from './Committee.js';
import { COMMITTEE_VERIFICATION_KEY } from './verification-keys/committee.js';
import { registryPermissions } from '../libs/account.js';
import {
    CommitteeRecord,
    CommitteeWitness,
} from '../storages/RegistryStorage.js';
import { EmptyRecordTree } from '../storages/SharedStorage.js';

export { getCommitteeVerificationKey, CommitteeRegistryContract };

/**
 * Verification key that every registered committee contract has
 */
const getCommitteeVerificationKey = () =>
    new VerificationKey({
        data: COMMITTEE_VERIFICATION_KEY.data,
        hash: Field(COMMITTEE_VERIFICATION_KEY.hash),
    });

/**
 * Create committee contracts with the approved code, state and permissions.
 * There is no owner: the approved code can not change, a new version of the
 * committee contract requires a new registry.
 */
class CommitteeRegistryContract extends SmartContract {
    // Records of all committee contracts
    @state(Field) root = State<Field>();
    @state(Field) count = State<Field>();

    events = { created: CommitteeRecord };

    async deploy(args?: DeployArgs) {
        await super.deploy(args);
        this.account.permissions.set(registryPermissions());
        this.root.set(EmptyRecordTree().getRoot());
        this.count.set(Field(0));
    }

    /**
     * Create a committee contract. Anyone can do it, so being registered says
     * nothing about the members.
     * The transaction must pay the account creation fee, and be signed with
     * the key of the new account.
     * @param address New account
     * @param owner Can set the members and settings of the committee
     * @param settings Initial settings
     * @param verificationKey Approved verification key
     */
    @method async create(
        address: PublicKey,
        owner: PublicKey,
        settings: CommitteeSettings,
        verificationKey: VerificationKey,
        witness: CommitteeWitness
    ) {
        verificationKey.hash.assertEquals(
            Field(COMMITTEE_VERIFICATION_KEY.hash),
            'Incorrect verification key'
        );
        owner.equals(PublicKey.empty()).assertFalse('Invalid owner');
        settings.assertValid();

        let update = AccountUpdate.createSigned(address);
        // An existing account could have a prepared state or actions
        update.account.isNew.requireEquals(Bool(true));
        update.account.verificationKey.set(verificationKey);
        initializeCommittee(update, owner, settings);

        let index = this.count.getAndRequireEquals();
        witness.calculateIndex().assertEquals(index);
        this.root.requireEquals(witness.calculateRoot(Field(0)));
        this.root.set(
            witness.calculateRoot(CommitteeRecord.calculateLeaf(address))
        );
        this.count.set(index.add(1));
        this.emitEvent('created', new CommitteeRecord({ index, address }));
    }
}
