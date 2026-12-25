import {
    AccountUpdate,
    Bool,
    Field,
    Group,
    Mina,
    Permissions,
    PrivateKey,
    PublicKey,
    UInt32,
    UInt64,
    VerificationKey,
} from 'o1js';
import { BATCH_SIZE } from '../constants.js';
import {
    BatchRecord,
    BatchWitness,
    CommitteeStorage,
    Dealing,
    DealingProgram,
    EmptyRecordTree,
    FOLD_SIZE,
    FoldProgram,
    KeyTree,
    OPEN_DELAY,
    ReservationRecord,
    ReserveMode,
    ReservedKey,
    Committee,
    STATE_INDEX,
    Settlement,
    SettlementProgram,
    SettlementProof,
    WINDOW_LIMITS,
    calculateSessionId,
    proveSettlement,
} from '../index.js';
import {
    TestCommittee,
    WINDOW,
    createSettings,
    range,
} from './helpers/committee.js';
import { Consumer } from './helpers/consumer.js';

/**
 * Rules of the committee contract, without generating proofs.
 * Methods still run, so all assertions except range checks are enforced.
 */
describe('CommitteeContract', () => {
    let network: Awaited<ReturnType<typeof Mina.LocalBlockchain>>;
    let test: TestCommittee;

    const paid = () =>
        createSettings({
            reserveMode: ReserveMode.PAID,
            price: UInt64.from(1e9),
            treasury: network.testAccounts[2],
        });
    const isOpen = () => test.contract.phase.get().toBigInt() === 1n;

    beforeAll(async () => {
        await DealingProgram.compile({ proofsEnabled: false });
        await FoldProgram.compile({ proofsEnabled: false });
        await SettlementProgram.compile({ proofsEnabled: false });
    });

    beforeEach(async () => {
        network = await Mina.LocalBlockchain({ proofsEnabled: false });
        Mina.setActiveInstance(network);
        test = await TestCommittee.create(network);
    });

    describe('Permissions', () => {
        it('Should give no authority to the key of the account', async () => {
            let edit = (change: (update: AccountUpdate) => void) =>
                test.send(async () => {
                    let update = AccountUpdate.createSigned(
                        test.contract.address
                    );
                    // Using the nonce is not allowed either
                    update.body.incrementNonce = Bool(false);
                    update.body.useFullCommitment = Bool(true);
                    update.body.preconditions.account.nonce = {
                        isSome: Bool(false),
                        value: { lower: UInt32.zero, upper: UInt32.MAXINT() },
                    };
                    change(update);
                }, [test.key]);
            await edit(() => undefined);
            await expect(
                edit((e) =>
                    AccountUpdate.setValue(e.body.update.appState[0], Field(1))
                )
            ).rejects.toThrow(/appState|not_permitted_app_state/);
            await expect(
                edit((e) => {
                    e.body.actions = AccountUpdate.Actions.pushEvent(
                        e.body.actions,
                        [Field(1)]
                    );
                })
            ).rejects.toThrow(/actions|not_permitted_action_state/);
            let verificationKey = await VerificationKey.dummy();
            await expect(
                edit((e) => e.account.verificationKey.set(verificationKey))
            ).rejects.toThrow(/verificationKey|not_permitted_verification_key/);
            await expect(
                edit((e) => e.account.permissions.set(Permissions.default()))
            ).rejects.toThrow(/permissions|not_permitted_permissions/);
        });
    });

    describe('Owner', () => {
        it('Should only accept valid committees', async () => {
            await test.setCommittee(5, 3);
            let { contract, committee } = test;
            expect(contract.committeeHash.get()).toEqual(committee.hash());

            let key = committee.keys[0];
            for (let invalid of [
                new Committee({ ...committee, T: Field(6) }),
                new Committee({ ...committee, T: Field(0) }),
                Committee.fromKeys(1, []),
                Committee.fromKeys(2, [key, Group.generator, key]),
                Committee.fromKeys(2, [key, Group.generator, key.neg()]),
            ])
                await expect(
                    test.sendAsOwner(() => contract.setCommittee(invalid))
                ).rejects.toThrow();
        });

        it('Should only accept valid settings', async () => {
            let { contract } = test;
            await test.sendAsOwner(() => contract.setSettings(paid()));
            for (let window of [WINDOW_LIMITS.MIN, WINDOW_LIMITS.MAX])
                await test.sendAsOwner(() =>
                    contract.setSettings(
                        createSettings({ window: UInt32.from(window) })
                    )
                );
            for (let invalid of [
                createSettings({ window: UInt32.from(WINDOW_LIMITS.MIN - 1) }),
                createSettings({ window: UInt32.from(WINDOW_LIMITS.MAX + 1) }),
                createSettings({ reserveMode: Field(2) }),
                createSettings({ ...paid(), price: UInt64.zero }),
                createSettings({ ...paid(), treasury: PublicKey.empty() }),
            ])
                await expect(
                    test.sendAsOwner(() => contract.setSettings(invalid))
                ).rejects.toThrow();
        });

        it('Should reject changes without the signature of the owner', async () => {
            await test.setCommittee(5, 3);
            let { contract } = test;
            for (let call of [
                () => contract.setCommittee(test.committee),
                () => contract.setSettings(paid()),
                () => contract.setOwner(test.server),
                () => contract.lockSettings(),
            ])
                await expect(test.send(call)).rejects.toThrow();
        });

        it('Should replace the owner', async () => {
            let { contract } = test;
            let [, , next] = network.testAccounts;
            await expect(
                test.sendAsOwner(() => contract.setOwner(PublicKey.empty()))
            ).rejects.toThrow('Invalid owner');
            await test.sendAsOwner(() => contract.setOwner(next));
            await expect(
                test.sendAsOwner(() => contract.setSettings(paid()))
            ).rejects.toThrow();
            await test.send(() => contract.setSettings(paid()), [next.key]);
        });

        it('Should lock settings permanently', async () => {
            let { contract } = test;
            let lock = () => test.sendAsOwner(() => contract.lockSettings());
            await test.sendAsOwner(() => contract.setSettings(paid()));
            await expect(lock()).rejects.toThrow('Committee is not set');
            await test.setCommittee(5, 3);
            for (let invalid of [
                createSettings(),
                createSettings({
                    ...paid(),
                    poolLimit: UInt32.from(BATCH_SIZE - 1),
                }),
            ]) {
                await test.sendAsOwner(() => contract.setSettings(invalid));
                await expect(lock()).rejects.toThrow();
            }
            await test.sendAsOwner(() => contract.setSettings(paid()));
            await lock();
            for (let call of [
                () => contract.setCommittee(test.committee),
                () => contract.setSettings(paid()),
                () => contract.setOwner(test.owner),
                () => contract.lockSettings(),
            ])
                await expect(test.sendAsOwner(call)).rejects.toThrow(
                    'Settings are locked'
                );
            await test.open();
            expect(isOpen()).toEqual(true);
        });

        it('Should not change a batch in progress', async () => {
            await test.setCommittee(5, 3);
            await test.open();
            for (let call of [
                () => test.contract.setCommittee(test.committee),
                () => test.contract.setSettings(paid()),
                () => test.contract.lockSettings(),
            ])
                await expect(test.sendAsOwner(call)).rejects.toThrow();
        });
    });

    describe('Open', () => {
        const openAt = (deadline: number) =>
            test.send(() => test.contract.open(UInt32.from(deadline)));

        it('Should require a committee', async () => {
            await expect(test.open()).rejects.toThrow('Committee is not set');
        });

        it('Should not let the caller choose the window', async () => {
            await test.setCommittee(5, 3);
            for (let deadline of [
                test.slot + WINDOW - 1,
                test.slot + WINDOW + OPEN_DELAY + 1,
                test.slot,
                WINDOW - 1,
            ])
                await expect(openAt(deadline)).rejects.toThrow();
            await openAt(test.slot + WINDOW);
            expect(isOpen()).toEqual(true);
            await expect(openAt(test.slot + WINDOW)).rejects.toThrow();
        });

        it('Should accept the longest delay', async () => {
            await test.setCommittee(5, 3);
            await openAt(test.slot + WINDOW + OPEN_DELAY);
            expect(isOpen()).toEqual(true);
        });

        it('Should respect the limit of the pool', async () => {
            await test.setCommittee(1, 1);
            let limit = (poolLimit: number) =>
                test.sendAsOwner(() =>
                    test.contract.setSettings(
                        createSettings({ poolLimit: UInt32.from(poolLimit) })
                    )
                );
            await limit(BATCH_SIZE - 1);
            await expect(test.open()).rejects.toThrow('Too many');
            await limit(BATCH_SIZE);
            await test.open();
            await test.deal(0);
            await test.close();
            let { proof, keys } = await test.settle(await test.fetchActions());
            await test.finalize(proof, keys!);
            // 7 keys are unreserved
            await limit(2 * BATCH_SIZE - 1);
            await expect(test.open()).rejects.toThrow('Too many');
            await limit(2 * BATCH_SIZE);
            await test.open();
        });
    });

    describe('Deal', () => {
        beforeEach(async () => {
            await test.setCommittee(3, 2);
            await test.open();
        });

        it('Should accept dealings until the deadline', async () => {
            await test.deal(0);
            let dealing = await test.createDealing(1);
            test.wait(Number(test.contract.deadline.get()) - test.slot);
            await test.send(() => test.contract.deal(...dealing));
            test.wait(1);
            await expect(
                test.send(() => test.contract.deal(...dealing))
            ).rejects.toThrow();
        });

        it('Should reject dealings of another batch or committee', async () => {
            let { contract } = test;
            for (let session of [
                calculateSessionId(contract.address, Field(0)),
                calculateSessionId(contract.address, Field(2)),
                calculateSessionId(contract.address, Field(1), Field(2)),
                calculateSessionId(test.server, Field(1)),
            ])
                await expect(
                    test.submit(...(await test.createDealing(0, session)))
                ).rejects.toThrow('Incorrect session');
        });

        it('Should reject dealings for another committee', async () => {
            let { committee } = test;
            test.committee = Committee.fromKeys(1, committee.keys.slice(0, 3));
            let dealing = await test.createDealing(0);
            await expect(test.submit(...dealing)).rejects.toThrow(
                'Incorrect committee'
            );
        });

        it('Should reject dealings that differ from the proof', async () => {
            let [dealing, proof] = await test.createDealing(0);
            for (let changes of [
                { dealer: Field(1) },
                { c: dealing.c.map((e, i) => (i === 0 ? e.add(1) : e)) },
                { C: [Group.generator, ...dealing.C.slice(1)] },
            ])
                await expect(
                    test.submit(new Dealing({ ...dealing, ...changes }), proof)
                ).rejects.toThrow();
        });

        it('Should only accept dealings of an open batch', async () => {
            let dealing = await test.createDealing(0);
            await test.close();
            await expect(
                test.send(() => test.contract.deal(...dealing))
            ).rejects.toThrow();
        });
    });

    describe('Settlement', () => {
        beforeEach(async () => {
            await test.setCommittee(3, 2);
            await test.open();
        });

        it('Should close once, and only after the deadline', async () => {
            let close = () => test.send(() => test.contract.close());
            test.wait(Number(test.contract.deadline.get()) - test.slot);
            await expect(close()).rejects.toThrow();
            test.wait(1);
            await close();
            await expect(close()).rejects.toThrow();
        });

        it('Should generate keys, and ignore repeated dealings', async () => {
            // More actions than a proof can process
            let dealings = [await test.deal(2), await test.deal(0)];
            for (let i = 0; i < FOLD_SIZE - 2; i++)
                await test.deal(i % 2 ? 2 : 0);
            dealings.push(await test.deal(1));
            await test.deal(1);
            await expect(test.fetchActions()).rejects.toThrow('not closed');
            await test.close();
            let actions = await test.fetchActions();
            expect(actions.length).toEqual(FOLD_SIZE + 2);
            let { proof, keys } = await test.settle(actions);
            await test.finalize(proof, keys!);

            expect(test.checkKeys(dealings, keys!.points)).toEqual(true);
            expect(proof.publicOutput.keyRoot).toEqual(keys!.getRoot());
            expect(proof.publicOutput.dealers).toEqual(Field(0b111));
            expect(test.contract.batchesRoot.get()).toEqual(
                test.storage.batchesRoot
            );
            for (let [key, entry] of [
                [0, 0],
                [6, 3],
            ]) {
                let witness = keys!.getKeyWitness(key, entry);
                expect(
                    witness.calculateRoot(
                        KeyTree.calculateLeaf(keys!.points[key][entry])
                    )
                ).toEqual(keys!.getRoot());
                expect(witness.calculateIndex().toBigInt()).toEqual(
                    KeyTree.calculateIndex(key, entry)
                );
            }
        });

        it('Should reject settlements that skip or change actions', async () => {
            await test.deal(0);
            await test.deal(1);
            await test.deal(2);
            await test.close();
            let actions = await test.fetchActions();
            let changed = actions.map((e) => [...e]);
            changed[0][changed[0].length - 1] = Field(1);
            for (let invalid of [
                actions.slice(0, 2), // accepted without the closing marker
                actions.slice(1),
                [actions[1], actions[0], actions[2]],
                [...actions, actions[0]],
                changed,
            ]) {
                let { proof, keys } = await test.settle(invalid);
                await expect(test.finalize(proof, keys!)).rejects.toThrow(
                    /action_state/
                );
            }
            let { proof, keys } = await test.settle(actions);
            await test.finalize(proof, keys!);
            await expect(test.finalize(proof, keys!)).rejects.toThrow();
        });

        it('Should reject settlements of another batch', async () => {
            await test.deal(0);
            await test.deal(1);
            let actions = () => test.fetchActions();
            await expect(
                (async () => {
                    let { proof } = await proveSettlement(
                        {
                            session: test.session,
                            committee: test.committee,
                            start: test.contract.cursor.get(),
                        },
                        []
                    );
                    await test.abort(proof);
                })()
            ).rejects.toThrow(); // still open
            await test.close();
            let { proof, keys } = await test.settle(await actions());
            let valid = proof.publicOutput;
            let forge = (changes: Partial<Settlement>) =>
                SettlementProof.dummy(
                    undefined,
                    new Settlement({ ...valid, ...changes }),
                    1
                ) as Promise<SettlementProof>;
            for (let changes of [
                { session: calculateSessionId(test.server, Field(1)) },
                { committeeHash: Field(1) },
                { start: Field(1) },
                { end: Field(1) },
                { isSuccessful: Bool(false) },
            ])
                await expect(
                    test.finalize(await forge(changes), keys!)
                ).rejects.toThrow();

            // Batches are stored in order
            for (let index of [1n, 2n])
                await expect(
                    test.send(() =>
                        test.contract.finalize(
                            proof,
                            new BatchWitness(
                                EmptyRecordTree().getWitness(index)
                            )
                        )
                    )
                ).rejects.toThrow();
            await test.finalize(await forge({}), keys!);
        });

        it('Should not discard a batch with enough dealers', async () => {
            await test.deal(0);
            await test.deal(1);
            await test.close();
            let { proof } = await test.settle(await test.fetchActions());
            await expect(test.abort(proof)).rejects.toThrow('Enough dealers');

            let fold = await FoldProgram.first(
                test.session,
                test.committee.hash(),
                test.contract.cursor.get(),
                range(FOLD_SIZE).map(() =>
                    Array(Dealing.sizeInFields()).fill(Field(0))
                ),
                range(FOLD_SIZE).map(() => Bool(false))
            );
            let prove = (dealers: number) => {
                let proof = fold.proof;
                proof.publicOutput.dealers = Field(dealers);
                return SettlementProgram.abort(proof, test.committee);
            };
            await prove(0b100);
            await expect(prove(0b101)).rejects.toThrow('Enough dealers');
        });

        it('Should not count forged actions', async () => {
            // These can not be dispatched, but settlements do not rely on it
            let [dealing] = await test.createDealing(0);
            let settle = async (changes: Partial<Dealing>[]) => {
                let { proof } = await test.settle(
                    changes.map((e) =>
                        Dealing.toFields(new Dealing({ ...dealing, ...e }))
                    )
                );
                return proof.publicOutput.dealers.toBigInt();
            };
            expect(await settle([{}, { dealer: Field(1) }])).toEqual(0b11n);
            expect(
                await settle([
                    {},
                    {},
                    { dealer: Field(20) },
                    { dealer: Field(-1) },
                    { dealer: Field(1), session: Field(1) },
                    { dealer: Field(1), committeeHash: Field(1) },
                ])
            ).toEqual(0b1n);
        });

        it('Should abort without enough dealers, then continue', async () => {
            let { contract } = test;
            // No dealing at all
            await test.close();
            let empty = await test.settle(await test.fetchActions());
            expect(empty.keys).toBeUndefined();
            await expect(
                test.finalize(empty.proof, new KeyTree([]))
            ).rejects.toThrow('Not enough dealers');
            await test.abort(empty.proof);
            expect(contract.batchCount.get()).toEqual(UInt32.zero);

            // One dealer is missing
            await test.open();
            await test.deal(1);
            await test.close();
            let failed = await test.settle(await test.fetchActions());
            await test.abort(failed.proof);

            // The next batches are not affected, with another committee
            await test.setCommittee(5, 3);
            for (let count = 1; count <= 2; count++) {
                await test.open();
                let dealings = [
                    await test.deal(4),
                    await test.deal(0),
                    await test.deal(3),
                ];
                await test.close();
                let { proof, keys } = await test.settle(
                    await test.fetchActions()
                );
                await test.finalize(proof, keys!);
                expect(test.checkKeys(dealings, keys!.points)).toEqual(true);
                expect(contract.batchCount.get()).toEqual(UInt32.from(count));
                expect(contract.batchesRoot.get()).toEqual(
                    test.storage.batchesRoot
                );
            }
        });
    });

    describe('Reservation', () => {
        const PRICE = 5e9;
        let treasury: Mina.TestPublicKey;
        let customer: PublicKey;
        const balance = (address: PublicKey) =>
            Mina.getBalance(address).toBigInt();
        const setMode = (reserveMode: Field) =>
            test.sendAsOwner(() =>
                test.contract.setSettings(
                    createSettings({
                        reserveMode,
                        price: UInt64.from(PRICE),
                        treasury,
                    })
                )
            );

        beforeEach(async () => {
            [, , treasury, customer] = network.testAccounts;
            await test.setCommittee(1, 1);
            await setMode(ReserveMode.PAID);
        });

        it('Should reserve different keys for a price', async () => {
            await test.generateKeys([0]);
            let { contract } = test;
            let before = [test.server, treasury].map(balance);
            await test.reserve(customer, 3);
            expect(balance(treasury) - before[1]).toEqual(BigInt(3 * PRICE));
            expect(before[0] - balance(test.server)).toEqual(BigInt(3 * PRICE));
            await test.reserve(test.owner, 4);

            expect(contract.reservedKeys.get()).toEqual(UInt32.from(7));
            expect(contract.reservationCount.get()).toEqual(UInt32.from(2));
            expect(contract.reservationsRoot.get()).toEqual(
                test.storage.reservationsRoot
            );
            let keys = range(7).map((e) => test.storage.getReservedKey(e));
            expect(keys.map((e) => e.reservation.customer.toBase58())).toEqual([
                ...range(3).map(() => customer.toBase58()),
                ...range(4).map(() => test.owner.toBase58()),
            ]);
            // The pool is empty
            await expect(test.reserve(customer, 1)).rejects.toThrow(
                'Not enough keys'
            );
        });

        it('Should reject invalid reservations', async () => {
            await expect(test.reserve(customer, 1)).rejects.toThrow(
                'Not enough keys'
            );
            await test.generateKeys([0]);
            await expect(test.reserve(customer, 0)).rejects.toThrow(
                'Invalid number of keys'
            );
            await expect(test.reserve(customer, 8)).rejects.toThrow(
                'Not enough keys'
            );
            await expect(test.reserve(PublicKey.empty(), 1)).rejects.toThrow(
                'Invalid customer'
            );
            // Records are stored in order
            await expect(
                test.send(() =>
                    test.contract.reserveKey(
                        customer,
                        UInt32.one,
                        test.storage.getReservationWitness(1)
                    )
                )
            ).rejects.toThrow();
        });

        it('Should reject a sender who can not pay', async () => {
            await test.generateKeys([0]);
            let poor = Mina.TestPublicKey.random();
            await test.send(async () => {
                let update = AccountUpdate.createSigned(test.server);
                update.send({ to: poor, amount: UInt64.from(PRICE) });
                AccountUpdate.fundNewAccount(test.server);
            });
            let reserve = async (count: number) => {
                let tx = await Mina.transaction(poor, () =>
                    test.contract.reserveKey(
                        customer,
                        UInt32.from(count),
                        test.storage.getReservationWitness()
                    )
                );
                await tx.prove();
                await tx.sign([poor.key]).send();
            };
            await expect(reserve(2)).rejects.toThrow(/Overflow|insufficient/i);
            await reserve(1);
            expect(balance(poor)).toEqual(0n);
        });

        it('Should require the owner if keys are not for sale', async () => {
            await setMode(ReserveMode.OWNER);
            await test.generateKeys([0]);
            await expect(test.reserve(customer, 1)).rejects.toThrow();
            let before = balance(treasury);
            await test.reserve(customer, 2, [test.owner.key]);
            expect(test.contract.reservedKeys.get()).toEqual(UInt32.from(2));
            expect(balance(treasury)).toEqual(before);
        });

        it('Should work without an owner', async () => {
            await test.sendAsOwner(() => test.contract.lockSettings());
            await test.generateKeys([0]);
            await test.reserve(customer, 7);
            // Reservations free the pool
            await test.generateKeys([0]);
            await test.reserve(customer, 7);
            expect(test.contract.reservedKeys.get()).toEqual(UInt32.from(14));
        });

        it('Should reserve keys while a batch is in progress', async () => {
            await test.generateKeys([0]);
            await test.open();
            await test.reserve(customer, 1);
            await test.deal(0);
            await test.reserve(customer, 1);
            await test.close();
            await test.reserve(customer, 1);
            let { proof, keys } = await test.settle(await test.fetchActions());
            await test.finalize(proof, keys!);
            await test.reserve(customer, 11);
            expect(test.contract.reservedKeys.get()).toEqual(UInt32.from(14));
        });
    });

    describe('Key lookup', () => {
        let consumer: Consumer;
        let keys: Group[][];
        let use: (
            key: ReservedKey,
            roots?: { batchesRoot: Field; reservationsRoot: Field }
        ) => Promise<void>;

        beforeEach(async () => {
            await test.setCommittee(1, 1);
            keys = (await test.generateKeys([0])).points;
            await test.generateKeys([0]);
            let key = PrivateKey.random();
            await test.send(async () => {
                consumer = await Consumer.create(
                    test.registry.contract.address,
                    test.server,
                    key.toPublicKey()
                );
            }, [key]);
            let owner = [test.owner.key];
            await test.reserve(test.server, 2, owner);
            await test.reserve(consumer.address, 7, owner);
            await test.reserve(test.server, 1, owner);
            use = (key, roots) =>
                test.send(() => consumer.use(test.getReference(key, roots)));
        });

        it('Should read the correct state', () => {
            let state = Mina.getAccount(test.contract.address).zkapp!.appState;
            expect(state[STATE_INDEX.BATCHES_ROOT]).toEqual(
                test.contract.batchesRoot.get()
            );
            expect(state[STATE_INDEX.RESERVATIONS_ROOT]).toEqual(
                test.contract.reservationsRoot.get()
            );
        });

        it('Should only use keys reserved for the caller', async () => {
            // Keys 2 to 8, from two batches
            for (let index of [2, 6, 7, 8]) {
                let key = test.storage.getReservedKey(index);
                await use(key);
                expect(consumer.index.get()).toEqual(Field(index));
                expect(consumer.publicKey.get()).toEqual(key.publicKey);
            }
            let own = test.storage.getReservedKey(2).reservation;
            let ownWitness = test.storage.getReservationWitness(1);
            for (let index of [0, 1, 9]) {
                let key = test.storage.getReservedKey(index);
                await expect(use(key)).rejects.toThrow();
                // With the caller's own reservation instead
                await expect(
                    use(
                        new ReservedKey({
                            ...key,
                            reservation: own,
                            reservationWitness: ownWitness,
                        })
                    )
                ).rejects.toThrow('Key is not reserved');
            }
            expect(() => test.storage.getReservedKey(10)).toThrow();
        });

        it('Should reject altered records', async () => {
            let key = test.storage.getReservedKey(2);
            let other = test.storage.getReservedKey(8);
            for (let changes of [
                { publicKey: Group.generator },
                { publicKey: other.publicKey },
                { keyWitness: other.keyWitness },
                { batch: other.batch },
                { batchWitness: other.batchWitness },
                {
                    reservation: new ReservationRecord({
                        ...key.reservation,
                        count: UInt32.from(8),
                    }),
                },
            ])
                await expect(
                    use(new ReservedKey({ ...key, ...changes }))
                ).rejects.toThrow();
        });

        it('Should reject the public share of a member', async () => {
            let share = new ReservedKey({
                ...test.storage.getReservedKey(2),
                publicKey: keys[2][1],
                keyWitness: new KeyTree(keys).getKeyWitness(2, 1),
            });
            await expect(use(share)).rejects.toThrow('Not a public key');
        });

        it('Should reject roots of another account', async () => {
            let fake = new CommitteeStorage();
            let genuine = test.storage;
            let entries = range(3).map(() => [Group.generator]);
            let tree = new KeyTree(entries);
            let { batch } = genuine.getReservedKey(2);
            fake.addBatch(
                new BatchRecord({ ...batch, keyRoot: tree.getRoot() }),
                tree
            );
            fake.addReservation(
                new ReservationRecord({
                    customer: consumer.address,
                    firstKey: UInt32.zero,
                    count: UInt32.from(3),
                })
            );
            let { batchesRoot, reservationsRoot } = genuine;
            let { reservation, reservationWitness } = genuine.getReservedKey(2);
            let fakeKey = fake.getReservedKey(2);
            for (let [key, roots] of [
                [fakeKey, fake],
                // Another public key, with the genuine reservation
                [
                    { ...fakeKey, reservation, reservationWitness },
                    { batchesRoot: fake.batchesRoot, reservationsRoot },
                ],
                // The key of another customer, with another reservation
                [
                    {
                        ...genuine.getReservedKey(0),
                        reservation: fakeKey.reservation,
                        reservationWitness: fakeKey.reservationWitness,
                    },
                    { batchesRoot, reservationsRoot: fake.reservationsRoot },
                ],
            ] as const)
                await expect(use(new ReservedKey(key), roots)).rejects.toThrow(
                    /app_state_precondition/
                );
        });
    });

    it('Should bind a record to all of its fields', () => {
        let fields = range(4).map((e) => Field(e + 1));
        let hashes = [
            fields,
            ...range(4).map((i) =>
                fields.map((e, j) => (i === j ? Field(9) : e))
            ),
        ]
            .map((e) => BatchRecord.fromFields(e))
            .map((e) => new BatchRecord(e as BatchRecord).hash().toString());
        expect(new Set(hashes).size).toEqual(5);
    });
});
