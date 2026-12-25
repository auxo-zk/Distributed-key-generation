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
    Scalar,
    UInt32,
    VerificationKey,
} from 'o1js';
import {
    ChunkHashes,
    CombinationProgram,
    CommitteeRoots,
    DealingProgram,
    DecryptionProgram,
    DecryptionResult,
    EncryptedTotal,
    FoldProgram,
    PackedValues,
    QueueProgram,
    REQUEST_LIMITS,
    RegistryStorage,
    RequestContract,
    RequestPhase,
    RequestRecord,
    RequestStorage,
    ResponseProgram,
    ResponseProof,
    Committee,
    SettlementProgram,
    Tally,
    WINDOW_LIMITS,
    getRequestVerificationKey,
} from '../index.js';
import { TestCommittee, WINDOW, range } from './helpers/committee.js';
import {
    Requester,
    TestRequest,
    TestRequestRegistry,
    encryptTotal,
} from './helpers/request.js';

/**
 * Rules of request contracts and their registry, without generating proofs
 */
describe('RequestContract', () => {
    let committee: TestCommittee;
    let registry: TestRequestRegistry;

    beforeAll(async () => {
        for (let program of [
            DealingProgram,
            FoldProgram,
            SettlementProgram,
            ResponseProgram,
            QueueProgram,
            CombinationProgram,
            DecryptionProgram,
        ])
            await program.compile({ proofsEnabled: false });
    });

    beforeEach(async () => {
        let network = await Mina.LocalBlockchain({ proofsEnabled: false });
        Mina.setActiveInstance(network);
        committee = await TestCommittee.create(network);
        registry = await TestRequestRegistry.create(committee);
    });

    describe('Registry', () => {
        let requester: PublicKey;

        beforeEach(() => {
            requester = PrivateKey.random().toPublicKey();
        });

        it('Should create accounts with the approved code and state', async () => {
            let key = PrivateKey.random();
            await registry.register(key, registry.getConfig(requester));
            await registry.register(
                PrivateKey.random(),
                registry.getConfig(requester)
            );
            expect(registry.contract.count.get()).toEqual(Field(2));
            expect(registry.contract.root.get()).toEqual(registry.storage.root);

            let account = new RequestContract(key.toPublicKey());
            let { zkapp, permissions } = Mina.getAccount(account.address);
            expect(zkapp!.verificationKey!.hash).toEqual(
                getRequestVerificationKey().hash
            );
            expect(account.requester.get().toBase58()).toEqual(
                requester.toBase58()
            );
            expect(account.committee.get().toBase58()).toEqual(
                committee.contract.address.toBase58()
            );
            expect(account.slot.get()).toEqual(Field(Requester.SLOT));
            expect(account.window.get()).toEqual(UInt32.from(WINDOW));
            expect(account.recordsRoot.get()).toEqual(
                new RequestStorage().root
            );
            // All other fields are zero
            expect(
                zkapp!.appState.slice(7).every((e) => e.equals(0).toBoolean())
            ).toEqual(true);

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
            await expect(account.deploy()).rejects.toThrow(
                'RequestRegistryContract'
            );
        });

        it('Should reject invalid accounts', async () => {
            let register = (
                changes: Parameters<typeof registry.getConfig>[1] = {},
                options: Parameters<typeof registry.register>[2] = {}
            ) =>
                registry.register(
                    PrivateKey.random(),
                    registry.getConfig(requester, changes),
                    options
                );
            await expect(
                register({}, { verificationKey: await VerificationKey.dummy() })
            ).rejects.toThrow('Incorrect verification key');
            await expect(
                register({ requester: PublicKey.empty() })
            ).rejects.toThrow('Invalid requester');
            await expect(register({ slot: Field(32) })).rejects.toThrow(
                'Invalid state position'
            );
            await expect(
                register({ window: UInt32.from(WINDOW_LIMITS.MIN - 1) })
            ).rejects.toThrow('Window is too short');
            await expect(
                register({ window: UInt32.from(WINDOW_LIMITS.MAX + 1) })
            ).rejects.toThrow('Window is too long');
            await expect(register({}, { signers: [] })).rejects.toThrow(
                'Invalid signature'
            );

            // A committee that is not registered
            let committees = new RegistryStorage();
            let unknown = PrivateKey.random().toPublicKey();
            committees.append(unknown);
            await expect(
                register({ committee: unknown }, { committees })
            ).rejects.toThrow(/app_state_precondition/);

            // Rewriting a record
            await register();
            let storage = new RegistryStorage();
            storage.append(requester);
            await expect(register({}, { storage })).rejects.toThrow(
                /app_state_precondition/
            );
            await expect(
                register({}, { storage: new RegistryStorage() })
            ).rejects.toThrow();
        });

        it('Should reject accounts that already exist', async () => {
            let key = PrivateKey.random();
            await committee.send(async () => {
                AccountUpdate.fundNewAccount(committee.server).send({
                    to: key.toPublicKey(),
                    amount: 1,
                });
            });
            let committees = committee.registry.storage;
            await expect(
                committee.send(
                    () =>
                        registry.contract.create(
                            key.toPublicKey(),
                            registry.getConfig(requester),
                            getRequestVerificationKey(),
                            committees.root,
                            committees.getAccountWitness(
                                committee.contract.address
                            ),
                            registry.storage.getNextWitness()
                        ),
                    [key]
                )
            ).rejects.toThrow(/is_new/i);
        });
    });

    describe('Requests', () => {
        const N = 3;
        const T = 2;
        let test: TestRequest;
        let contract: RequestContract;
        let total: EncryptedTotal;
        let tally: Tally;
        let values: PackedValues;

        beforeEach(async () => {
            await committee.setCommittee(N, T);
            let keys = await committee.generateKeys([0, 2]);
            let shares = committee.getShares(committee.dealings);
            test = await TestRequest.create(registry, shares, keys);
            contract = test.contract;
            let owner = [committee.owner.key];
            await committee.reserve(committee.server, 1, owner);
            await committee.reserve(contract.address, 3, owner);
            total = encryptTotal(keys.publicKeys[1], 3, [
                { 0: 3n, 2: 5n },
                { 0: 4n },
            ]);
            tally = Tally.from(1, total);
            values = PackedValues.fromValues([7n, 0n, 5n]);
        });

        const openRequest = async () => {
            await test.publish(tally);
            await test.open(tally);
        };

        it('Should decrypt a tally', async () => {
            await openRequest();
            expect(contract.count.get()).toEqual(Field(1));
            expect(contract.threshold.get()).toEqual(Field(T));
            await test.respond(2, 0, total);
            // Anyone can copy a response, or a member can repeat it
            await test.respond(2, 0, total);
            await expect(test.prove(total)).rejects.toThrow(
                'Not enough responses'
            );
            await test.respond(0, 0, total);
            let result = await test.prove(total);
            expect(result.values.toValues().slice(0, 4)).toEqual([
                7n,
                0n,
                5n,
                0n,
            ]);
            await test.finalize(result.proof, result.values);
            expect(contract.phase.get()).toEqual(RequestPhase.IDLE);
            expect(contract.recordsRoot.get()).toEqual(test.storage.root);

            // The requester can use it
            let { requester, storage } = test;
            let read = (
                changes: Partial<DecryptionResult> = {},
                expected = tally
            ) => {
                let reference = new DecryptionResult({
                    ...storage.getResult(1, result.values, 1),
                    ...changes,
                });
                return committee.send(() =>
                    requester.read(expected, reference)
                );
            };
            await expect(read({ values: total.hashesOfR })).rejects.toThrow(
                'Incorrect values'
            );
            await expect(read({ recordsRoot: Field(1) })).rejects.toThrow(
                'Incorrect record'
            );
            let forged = new RequestStorage();
            let record = new RequestRecord({
                request: Field(1),
                tally: tally.hash(contract.address),
                result: total.hashesOfR.hash(),
            });
            forged.set(1, record);
            await expect(
                read({
                    recordsRoot: forged.root,
                    record,
                    witness: forged.getWitness(1),
                    values: total.hashesOfR,
                })
            ).rejects.toThrow(/app_state_precondition/);
            await read();
            expect(requester.result.get()).toEqual(
                DecryptionResult.hashValues(result.values, 1).hash()
            );

            // Each key can only be used once, even for the same tally
            await expect(test.open(tally)).rejects.toThrow(
                'Key is already used'
            );
            let single = encryptTotal(test.keys.publicKeys[1], 1, [{ 0: 3n }]);
            let second = Tally.from(1, single);
            await test.publish(second);
            // The result does not belong to the new tally
            await expect(read({}, second)).rejects.toThrow('Incorrect tally');
            await expect(test.open(second)).rejects.toThrow(
                'Key is already used'
            );
            // Another key can be used, and old responses do not count
            let next = encryptTotal(test.keys.publicKeys[2], 1, [{ 0: 9n }]);
            let nextTally = Tally.from(2, next);
            await test.publish(nextTally);
            await test.open(nextTally);
            await test.respond(1, 0, next);
            await expect(test.prove(next)).rejects.toThrow(
                'Not enough responses'
            );
            await test.respond(0, 0, next);
            let nextResult = await test.prove(next);
            await test.finalize(nextResult.proof, nextResult.values);
            expect(contract.recordsRoot.get()).toEqual(storage.root);
            expect(nextResult.values.toValues()[0]).toEqual(9n);
        });

        it('Should only open tallies of the requester', async () => {
            await expect(test.open(tally)).rejects.toThrow(
                /app_state_precondition/
            );
            // For another request contract
            await test.publish(tally, committee.contract.address);
            await expect(test.open(tally)).rejects.toThrow(
                /app_state_precondition/
            );
            await test.publish(tally);
            let changed = new Tally({ ...tally, encryptedR: Field(1) });
            await expect(test.open(changed)).rejects.toThrow(
                /app_state_precondition/
            );
            await test.open(tally);
            await expect(test.open(tally)).rejects.toThrow(
                /app_state_precondition/
            );
        });

        it('Should reject invalid requests', async () => {
            let open = async (
                changes: Partial<Tally>,
                options: Parameters<typeof test.open>[1] = {}
            ) => {
                let changed = new Tally({ ...tally, ...changes });
                await test.publish(changed);
                await test.open(changed, options);
            };
            let { storage, committee: members, server } = committee;
            for (let chunks of [0, 8])
                await expect(open({ chunks: Field(chunks) })).rejects.toThrow(
                    'Invalid number of chunks'
                );
            // Reserved for someone else
            await expect(open({ key: Field(0) })).rejects.toThrow();
            await expect(
                open({}, { key: storage.getReservedKey(2) })
            ).rejects.toThrow('Incorrect key');
            let lower = new Committee({ ...members, T: Field(1) });
            await expect(open({}, { committee: lower })).rejects.toThrow(
                'Incorrect committee'
            );
            for (let change of [-6, 30])
                await expect(
                    open(
                        {},
                        {
                            deadline: UInt32.from(
                                committee.slot + WINDOW + 5 + change
                            ),
                        }
                    )
                ).rejects.toThrow(/Valid_while_precondition/);

            // State of the committee that is not on-chain
            await test.publish(tally);
            let copy = new CommitteeRoots({
                batchesRoot: storage.batchesRoot,
                reservationsRoot: storage.reservationsRoot,
            });
            let key = storage.getReservedKey(1);
            await committee.reserve(server, 1, [committee.owner.key]);
            await expect(
                committee.send(() =>
                    contract.open(
                        tally,
                        copy,
                        key,
                        members,
                        test.storage.getWitness(1),
                        test.nextDeadline
                    )
                )
            ).rejects.toThrow(/app_state_precondition/);
            await test.open(tally);
        });

        it('Should only accept correct responses of members', async () => {
            await openRequest();
            let share = (member: number, key = 1) => test.shares[member][key];
            // Share of another member, or of another key
            for (let wrong of [share(1), share(0, 0), Scalar.random()])
                await expect(
                    test.respond(0, 0, total, { share: wrong })
                ).rejects.toThrow('Incorrect share');
            await expect(
                test.respond(0, 0, total, { share: share(1), entry: 2 })
            ).rejects.toThrow('Incorrect member');
            // Unused positions of the committee
            for (let member of [N, 20])
                for (let e of [Scalar.from(0), Scalar.random()])
                    await expect(
                        test.respond(member, 0, total, { share: e })
                    ).rejects.toThrow();
            // The position before the first member is the public key
            await expect(
                test.respond(-1, 0, total, { share: share(0), entry: 0 })
            ).rejects.toThrow('Incorrect member');
            await expect(
                test.respond(0, 0, total, {
                    points: range(144).map(() => Group.generator),
                })
            ).rejects.toThrow('Incorrect points');
            let other = encryptTotal(Group.generator, 3, [{ 0: 1n }]);
            await expect(test.respond(0, 0, other)).rejects.toThrow(
                'Incorrect chunks'
            );

            // A correct proof for another statement
            let [points, proof] = await test.createResponse(0, 0, total);
            for (let [change, error] of [
                [{ tally: tally.hash(committee.contract.address) }, 'tally'],
                [{ encryptedR: tally.encryptedM }, 'points'],
                [{ keyRoot: Field(1) }, 'key'],
                [{ keyEntry: Field(0) }, 'key'],
            ] as const) {
                let changed = (await ResponseProof.dummy(
                    { ...proof.publicInput, ...change },
                    proof.publicOutput,
                    0
                )) as ResponseProof;
                await expect(test.submit(points, changed)).rejects.toThrow(
                    `Incorrect ${error}`
                );
            }
            await expect(test.submit(total.R[0], proof)).rejects.toThrow(
                'Incorrect response'
            );
            await test.submit(points, proof);

            committee.wait(WINDOW + 10);
            await expect(test.respond(1, 0, total)).rejects.toThrow(
                /Valid_while_precondition/
            );
        });

        it('Should extend the window after a quiet period', async () => {
            await openRequest();
            await test.respond(0, 0, total);
            let extend = (change = 0) =>
                committee.send(() =>
                    contract.extend(test.nextDeadline.add(change))
                );
            await expect(extend()).rejects.toThrow(
                'The quiet period is not over'
            );
            let deadline = Number(contract.deadline.get());
            committee.wait(
                deadline + REQUEST_LIMITS.QUIET_PERIOD - committee.slot
            );
            await expect(extend()).rejects.toThrow(
                'The quiet period is not over'
            );
            committee.wait(20);
            await expect(extend(30)).rejects.toThrow(
                /Valid_while_precondition/
            );
            await extend();
            // Earlier responses still count
            await test.respond(1, 0, total);
            // Results are accepted after the deadline
            committee.wait(WINDOW + 10);
            let result = await test.prove(total);
            await test.finalize(result.proof, result.values);
        });

        it('Should reject proofs of other statements', async () => {
            await openRequest();
            await test.respond(0, 0, total);
            let finalize = async (
                changes: Parameters<typeof test.createStatement>[2],
                published = values
            ) =>
                test.finalize(
                    await test.createStatement(total, values, changes),
                    published
                );
            await expect(finalize({ request: Field(2) })).rejects.toThrow(
                'Incorrect request'
            );
            await expect(finalize({ threshold: Field(1) })).rejects.toThrow(
                'Incorrect threshold'
            );
            await expect(finalize({ chunks: Field(2) })).rejects.toThrow(
                'Missing chunks'
            );
            await expect(
                finalize({ encrypted: total.hashesOfR })
            ).rejects.toThrow('Incorrect tally');
            await expect(
                finalize({ actionState: Reducer.initialActionState.add(1) })
            ).rejects.toThrow(/action_state/);
            await expect(
                finalize({ values: ChunkHashes.empty() })
            ).rejects.toThrow('Incorrect values');
            await expect(
                finalize({}, PackedValues.fromValues([8n, 0n, 5n]))
            ).rejects.toThrow('Incorrect values');
            // Replacing all records
            let proof = await test.createStatement(total, values);
            let other = new RequestStorage();
            other.set(
                2,
                new RequestRecord({
                    request: Field(1),
                    tally: Field(1),
                    result: Field(1),
                })
            );
            await expect(
                committee.send(() =>
                    contract.finalize(proof, values, other.getWitness(1))
                )
            ).rejects.toThrow(/app_state_precondition/);
            await finalize({});
            // The same proof can not be used again
            await expect(finalize({})).rejects.toThrow();
        });

        it('Should give up a request after it expires', async () => {
            // Key 0 must not be marked as used before any request
            await expect(
                committee.send(() =>
                    contract.expire(new RequestStorage().getWitness(0))
                )
            ).rejects.toThrow(/app_state_precondition/);
            await openRequest();
            await expect(test.expire()).rejects.toThrow(
                /Valid_while_precondition/
            );
            let expiry = Number(contract.expiry.get());
            expect(expiry - committee.slot).toBeGreaterThanOrEqual(
                REQUEST_LIMITS.EXPIRY
            );
            committee.wait(expiry - committee.slot);
            await expect(test.expire()).rejects.toThrow(
                /Valid_while_precondition/
            );
            committee.wait(1);
            await test.expire();
            expect(contract.phase.get()).toEqual(RequestPhase.IDLE);
            expect(contract.recordsRoot.get()).toEqual(test.storage.root);
            // The key stays used, and there is no result
            await expect(test.open(tally)).rejects.toThrow(
                'Key is already used'
            );
            await expect(
                committee.send(() =>
                    test.requester.read(
                        tally,
                        test.storage.getResult(1, values, 1)
                    )
                )
            ).rejects.toThrow('Request has expired');
        });

        it('Should give no authority to the key of the account', async () => {
            let edit = (change: (e: AccountUpdate) => void) =>
                committee.send(async () => {
                    let update = AccountUpdate.createSigned(contract.address);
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
                    AccountUpdate.setValue(e.body.update.appState[6], Field(1))
                )
            ).rejects.toThrow(/appState|not_permitted_app_state/);
            await expect(
                edit((e) => {
                    e.body.actions = AccountUpdate.Actions.pushEvent(
                        e.body.actions,
                        [Field(1)]
                    );
                })
            ).rejects.toThrow(/actions|not_permitted/i);
        });
    });
});
