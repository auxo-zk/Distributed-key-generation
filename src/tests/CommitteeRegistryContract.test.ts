import {
    AccountUpdate,
    Bool,
    Field,
    Group,
    Mina,
    Permissions,
    PrivateKey,
    PublicKey,
    Reducer,
    UInt32,
    UInt64,
    VerificationKey,
} from 'o1js';
import {
    BatchRecord,
    CommitteeContract,
    CommitteeSettings,
    CommitteeStorage,
    CommitteeWitness,
    DealingProgram,
    EmptyRecordTree,
    FoldProgram,
    KeyReference,
    KeyTree,
    RegistryStorage,
    ReservationRecord,
    STATE_INDEX,
    SettlementProgram,
    WINDOW_LIMITS,
    getCommitteeVerificationKey,
} from '../index.js';
import { TestRegistry, createSettings } from './helpers/committee.js';
import { Consumer } from './helpers/consumer.js';

/**
 * Rules of the registry, without generating proofs
 */
describe('CommitteeRegistryContract', () => {
    let test: TestRegistry;

    beforeAll(async () => {
        for (let program of [DealingProgram, FoldProgram, SettlementProgram])
            await program.compile({ proofsEnabled: false });
    });

    beforeEach(async () => {
        let network = await Mina.LocalBlockchain({ proofsEnabled: false });
        Mina.setActiveInstance(network);
        test = await TestRegistry.create(network);
    });

    /**
     * Update an account with only the signature of its key
     */
    const editAs = (key: PrivateKey, change: (e: AccountUpdate) => void) =>
        test.send(async () => {
            let update = AccountUpdate.createSigned(key.toPublicKey());
            update.body.incrementNonce = Bool(false);
            update.body.useFullCommitment = Bool(true);
            update.body.preconditions.account.nonce = {
                isSome: Bool(false),
                value: { lower: UInt32.zero, upper: UInt32.MAXINT() },
            };
            change(update);
        }, [key]);

    it('Should create accounts with the approved code and state', async () => {
        let settings = createSettings({
            window: UInt32.from(50),
            poolLimit: UInt32.from(21),
            reserveMode: Field(1),
            price: UInt64.from(3),
            treasury: test.server,
        });
        let key = PrivateKey.random();
        await test.register(key, settings);

        let committee = new CommitteeContract(key.toPublicKey());
        let { zkapp, permissions } = Mina.getAccount(committee.address);
        expect(zkapp!.verificationKey!.hash).toEqual(
            getCommitteeVerificationKey().hash
        );
        expect(committee.owner.get().toBase58()).toEqual(test.owner.toBase58());
        expect(CommitteeSettings.toFields(committee.settings.get())).toEqual(
            CommitteeSettings.toFields(settings)
        );
        let emptyRoot = EmptyRecordTree().getRoot();
        expect(committee.cursor.get()).toEqual(Reducer.initialActionState);
        expect(committee.batchesRoot.get()).toEqual(emptyRoot);
        expect(committee.reservationsRoot.get()).toEqual(emptyRoot);
        for (let state of [
            committee.committeeHash,
            committee.phase,
            committee.session,
        ])
            expect(state.get()).toEqual(Field(0));
        for (let state of [
            committee.deadline,
            committee.batchCount,
            committee.reservedKeys,
            committee.reservationCount,
        ])
            expect(state.get()).toEqual(UInt32.zero);
        // Everything else can never change
        let { editState, editActionState, access, receive, ...others } =
            permissions;
        expect([editState, editActionState]).toEqual([
            Permissions.proof(),
            Permissions.proof(),
        ]);
        expect([access, receive]).toEqual([
            Permissions.none(),
            Permissions.none(),
        ]);
        let { setVerificationKey, ...impossible } = others;
        expect(setVerificationKey.auth).toEqual(Permissions.impossible());
        for (let permission of Object.values(impossible))
            expect(permission).toEqual(Permissions.impossible());
    });

    it('Should record all committees', async () => {
        for (let i = 0; i < 3; i++) await test.register(PrivateKey.random());
        let { contract, storage } = test;
        expect(contract.count.get()).toEqual(Field(3));
        expect(contract.root.get()).toEqual(storage.root);
    });

    it('Should not create an account without its signature', async () => {
        await expect(
            test.register(
                PrivateKey.random(),
                undefined,
                undefined,
                undefined,
                undefined,
                []
            )
        ).rejects.toThrow('Invalid signature');
    });

    it('Should reject other code, settings and positions', async () => {
        let register = (
            settings?: CommitteeSettings,
            owner?: PublicKey,
            verificationKey?: VerificationKey,
            witness?: CommitteeWitness
        ) =>
            test.register(
                PrivateKey.random(),
                settings,
                owner,
                verificationKey,
                witness
            );
        await expect(
            register(undefined, undefined, await VerificationKey.dummy())
        ).rejects.toThrow('Incorrect verification key');
        await expect(register(undefined, PublicKey.empty())).rejects.toThrow(
            'Invalid owner'
        );
        await expect(
            register(
                createSettings({ window: UInt32.from(WINDOW_LIMITS.MIN - 1) })
            )
        ).rejects.toThrow();
        // Skipping an empty position, with an otherwise valid witness
        let skipped = new CommitteeWitness(EmptyRecordTree().getWitness(1n));
        await expect(
            register(undefined, undefined, undefined, skipped)
        ).rejects.toThrow();
        // Replacing a record
        let replaced = test.storage.getNextWitness();
        await register();
        await expect(
            register(undefined, undefined, undefined, replaced)
        ).rejects.toThrow();
        // Rewriting the previous record, by using another tree
        let other = new RegistryStorage();
        other.append(test.server);
        await expect(
            register(undefined, undefined, undefined, other.getNextWitness())
        ).rejects.toThrow(/app_state_precondition/);
        await register();
    });

    it('Should reject accounts that already exist', async () => {
        let key = PrivateKey.random();
        await test.register(key);
        // Without the creation fee, which is not needed
        let create = (key: PrivateKey) =>
            test.send(
                () =>
                    test.contract.create(
                        key.toPublicKey(),
                        test.owner,
                        createSettings(),
                        getCommitteeVerificationKey(),
                        test.storage.getNextWitness()
                    ),
                [key]
            );
        await expect(create(key)).rejects.toThrow();

        // An ordinary account, with all default permissions
        let ordinary = PrivateKey.random();
        await test.send(async () => {
            let update = AccountUpdate.fundNewAccount(test.server);
            update.send({ to: ordinary.toPublicKey(), amount: 1 });
        });
        await expect(create(ordinary)).rejects.toThrow(/is_new/i);
    });

    it('Should give no authority to the key of the registry', async () => {
        await editAs(test.key, () => undefined);
        await expect(
            editAs(test.key, (e) =>
                AccountUpdate.setValue(e.body.update.appState[0], Field(1))
            )
        ).rejects.toThrow(/appState|not_permitted_app_state/);
        await expect(
            editAs(test.key, (e) =>
                e.account.permissions.set(Permissions.default())
            )
        ).rejects.toThrow(/permissions|not_permitted_permissions/);
        await expect(
            editAs(test.key, (e) =>
                e.account.verificationKey.set(getCommitteeVerificationKey())
            )
        ).rejects.toThrow(/verificationKey|not_permitted_verification_key/);
    });

    it('Should not deploy committee contracts directly', async () => {
        let committee = new CommitteeContract(test.server);
        await expect(committee.deploy()).rejects.toThrow(
            'CommitteeRegistryContract'
        );
    });

    describe('Fake committee', () => {
        const createConsumer = async (registry: PublicKey) => {
            let key = PrivateKey.random();
            await test.send(async () => {
                await Consumer.create(registry, test.server, key.toPublicKey());
            }, [key]);
            return new Consumer(key.toPublicKey());
        };

        /**
         * Create an account with a prepared state, by signature
         */
        const createAccount = async (state: { [index: number]: Field }) => {
            let key = PrivateKey.random();
            await test.send(async () => {
                AccountUpdate.fundNewAccount(test.server);
                let update = AccountUpdate.createSigned(key.toPublicKey());
                update.account.verificationKey.set(
                    getCommitteeVerificationKey()
                );
                update.body.update.appState.forEach((e, i) =>
                    AccountUpdate.setValue(e, state[i] ?? Field(0))
                );
            }, [key]);
            return key.toPublicKey();
        };

        /**
         * A committee with a known secret key, reserved for a customer
         */
        const createFake = async (customer: PublicKey) => {
            let storage = new CommitteeStorage();
            let keys = new KeyTree([[Group.generator]]);
            storage.addBatch(
                new BatchRecord({
                    session: Field(1),
                    committeeHash: Field(1),
                    dealers: Field(1),
                    keyRoot: keys.getRoot(),
                }),
                keys
            );
            storage.addReservation(
                new ReservationRecord({
                    customer,
                    firstKey: UInt32.zero,
                    count: UInt32.one,
                })
            );
            let { batchesRoot, reservationsRoot } = storage;
            let committee = await createAccount({
                [STATE_INDEX.BATCHES_ROOT]: batchesRoot,
                [STATE_INDEX.RESERVATIONS_ROOT]: reservationsRoot,
            });
            let registry = new RegistryStorage();
            registry.append(committee);
            return {
                registry,
                reference: new KeyReference({
                    registryRoot: registry.root,
                    committee,
                    committeeWitness: registry.getAccountWitness(committee),
                    batchesRoot,
                    reservationsRoot,
                    key: storage.getReservedKey(0),
                }),
            };
        };

        it('Should not be accepted by other contracts', async () => {
            let consumer = await createConsumer(test.contract.address);
            let { reference } = await createFake(consumer.address);
            // With an invented registry root
            await expect(
                test.send(() => consumer.use(reference))
            ).rejects.toThrow(/app_state_precondition/);

            // With the witness of a registered committee
            let genuine = PrivateKey.random();
            await test.register(genuine);
            let changed = new KeyReference({
                ...reference,
                registryRoot: test.storage.root,
                committeeWitness: test.storage.getAccountWitness(
                    genuine.toPublicKey()
                ),
            });
            await expect(
                test.send(() => consumer.use(changed))
            ).rejects.toThrow('Committee is not registered');
        });

        // Shows that nothing but the registry stops a fake committee
        it('Should be accepted if the trusted registry is fake', async () => {
            let registryKey = PrivateKey.random();
            let consumer = await createConsumer(registryKey.toPublicKey());
            let { registry, reference } = await createFake(consumer.address);
            await test.send(async () => {
                AccountUpdate.fundNewAccount(test.server);
                AccountUpdate.setValue(
                    AccountUpdate.createSigned(registryKey.toPublicKey()).body
                        .update.appState[0],
                    registry.root
                );
            }, [registryKey]);
            await test.send(() => consumer.use(reference));
            expect(consumer.publicKey.get()).toEqual(Group.generator);
        });
    });
});
