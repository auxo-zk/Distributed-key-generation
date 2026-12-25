import {
    AccountUpdate,
    Bool,
    Field,
    Group,
    Mina,
    Permissions,
    PrivateKey,
    TokenId,
} from 'o1js';
import {
    CombinationProgram,
    DealingProgram,
    DecryptionProgram,
    DecryptionResult,
    EncryptionBatchProgram,
    EncryptionProgram,
    FoldProgram,
    GROUP_SIZE,
    KeyTree,
    MAX_GROUPS,
    NextKey,
    QueueProgram,
    QueueSum,
    REQUEST_LIMITS,
    RequesterPhase,
    ReservedKey,
    ResponseProgram,
    SettlementProgram,
    SumProgram,
    Tally,
    TotalProgram,
    callerPermissions,
    fetchSubmissions,
    proveBatch,
    proveSum,
    proveTotal,
} from '../index.js';
import { TestCommittee, WINDOW } from './helpers/committee.js';
import { TestRequest, TestRequestRegistry } from './helpers/request.js';
import { MAXIMUM, TestRequester } from './helpers/requester.js';

/**
 * Rules of requester contracts, without generating proofs
 */
describe('RequesterContract', () => {
    const N = 3;
    const T = 2;
    let committee: TestCommittee;
    let registry: TestRequestRegistry;
    let keys: KeyTree;
    let test: TestRequester;

    beforeAll(async () => {
        for (let program of [
            DealingProgram,
            FoldProgram,
            SettlementProgram,
            ResponseProgram,
            QueueProgram,
            CombinationProgram,
            DecryptionProgram,
            EncryptionProgram,
            EncryptionBatchProgram,
            SumProgram,
            TotalProgram,
        ])
            await program.compile({ proofsEnabled: false });
    });

    const createRequest = () =>
        new TestRequest(
            registry,
            committee.getShares(committee.dealings),
            keys
        );

    beforeEach(async () => {
        let network = await Mina.LocalBlockchain({ proofsEnabled: false });
        Mina.setActiveInstance(network);
        committee = await TestCommittee.create(network);
        registry = await TestRequestRegistry.create(committee);
        await committee.setCommittee(N, T);
        keys = await committee.generateKeys([0, 2]);
        test = await TestRequester.create(registry, createRequest());
        // Keys 1 to 3 belong to the request contract
        let owner = [committee.owner.key];
        await committee.reserve(committee.server, 1, owner);
        await committee.reserve(test.request.contract.address, 3, owner);
    });

    const send = (call: () => Promise<void>, signers: PrivateKey[] = []) =>
        committee.send(call, signers);

    describe('Deployment', () => {
        it('Should set and lock the settings', async () => {
            let { contract, useCase, request } = test;
            expect(contract.requestContract.get()).toEqual(
                request.contract.address
            );
            expect(contract.caller.get()).toEqual(useCase.address);
            expect(contract.minimumEntries.get()).toEqual(Field(2));
            expect(contract.phase.get()).toEqual(RequesterPhase.IDLE);
            expect(
                Mina.hasAccount(
                    contract.address,
                    TokenId.derive(useCase.address)
                )
            ).toEqual(true);

            let { permissions } = Mina.getAccount(contract.address);
            expect(permissions.editState).toEqual(Permissions.proof());
            expect(permissions.editActionState).toEqual(Permissions.proof());
            expect(permissions.setPermissions).toEqual(
                Permissions.impossible()
            );
            expect(permissions.setVerificationKey.auth).toEqual(
                Permissions.impossible()
            );
            let caller = Mina.getAccount(useCase.address).permissions;
            expect(caller.access).toEqual(Permissions.proof());
            expect(caller.setPermissions).toEqual(Permissions.impossible());
        });

        it('Should reject unsafe settings', async () => {
            let safe = callerPermissions();
            for (let permissions of [
                Permissions.default(),
                { ...safe, access: Permissions.proofOrSignature() },
                { ...safe, setPermissions: Permissions.signature() },
            ])
                await expect(
                    TestRequester.create(registry, createRequest(), {
                        permissions,
                    })
                ).rejects.toThrow('Permissions of the caller are not safe');
            for (let minimumEntries of [0, 1.5, 2 ** 32])
                await expect(
                    TestRequester.create(registry, createRequest(), {
                        minimumEntries,
                    })
                ).rejects.toThrow('Invalid minimum number of entries');
        });
    });

    it('Should collect, decrypt and read totals', async () => {
        let { request, contract, useCase } = test;
        // 10 groups are arranged in 2 chunks
        let collection = await test.start(1, 10);
        expect(contract.collection.get()).toEqual(collection.hash());
        await test.submit([
            await test.encrypt(collection, 0, [1n, 2n]),
            await test.encrypt(collection, 9, [5n]),
        ]);
        await test.submit([
            await test.encrypt(collection, 9, [6n]),
            await test.encrypt(collection, 0, [3n, 0n, 7n]),
        ]);
        await test.stop();
        let result = await test.prove(collection);
        await test.publish(collection, result);
        expect(contract.phase.get()).toEqual(RequesterPhase.PUBLISHED);

        let tally = Tally.from(1, result.total);
        await request.open(tally);
        for (let member of [0, 2])
            for (let chunk of [0, 1])
                await request.respond(member, chunk, result.total);
        let decryption = await request.prove(result.total);
        let values = decryption.values.toValues();
        expect(values.slice(0, 4)).toEqual([4n, 2n, 7n, 0n]);
        expect(values[9 * GROUP_SIZE]).toEqual(11n);

        // The next collection has to wait
        await expect(test.start(2, 1, 1)).rejects.toThrow(
            'Previous total is not finished'
        );
        await request.finalize(decryption.proof, decryption.values);
        let read = request.storage.getResult(1, decryption.values, 2);
        await expect(
            test.read(new Tally({ ...tally, chunks: Field(1) }), read)
        ).rejects.toThrow();
        await test.read(tally, read);
        expect(useCase.result.get()).toEqual(
            DecryptionResult.hashValues(decryption.values, 2).hash()
        );

        // A wrong record is not accepted either
        await expect(test.start(2, 1, 2)).rejects.toThrow(
            'Previous total is not finished'
        );
        let next = await test.start(2, 1, 1);
        // Old entries are for another key
        await expect(
            test.submit([await test.encrypt(collection, 0, [1n])])
        ).rejects.toThrow('Incorrect collection');
        for (let value of [8n, 9n])
            await test.submit([await test.encrypt(next, 0, [value])]);
        await test.stop();
        let second = await test.prove(next);
        await test.publish(next, second);
        await request.open(Tally.from(2, second.total));

        // Expired requests are finished
        committee.wait(WINDOW + REQUEST_LIMITS.EXPIRY + 50);
        await request.expire();
        await test.start(3, 1, 2);
    });

    it('Should only be called by the use case', async () => {
        let { contract, useCase } = test;
        const expectOnlyUseCase = async (call: () => Promise<void>) => {
            await expect(send(call)).rejects.toThrow(
                'Top-level account update'
            );
            for (let signers of [[], [test.useCaseKey]])
                await expect(
                    send(async () => {
                        let parent = AccountUpdate.create(useCase.address);
                        if (signers.length) {
                            parent.requireSignature();
                            // Not permitted, and not needed by an attacker
                            parent.body.incrementNonce = Bool(false);
                            parent.body.useFullCommitment = Bool(true);
                        }
                        await call();
                        parent.approve(contract.self);
                    }, signers)
                ).rejects.toThrow('Update_not_permitted_access');
            // Another contract
            await expect(
                send(async () => {
                    let parent = AccountUpdate.create(committee.server);
                    await call();
                    parent.approve(contract.self);
                })
            ).rejects.toThrow('Token_owner_not_caller');
        };

        await expectOnlyUseCase(() =>
            contract.useKey(Field(1), test.getNextKey(1))
        );
        let collection = await test.start(1, 1);
        let { batch, proof } = await proveBatch([
            await test.encrypt(collection, 0, [1n]),
        ]);
        await expectOnlyUseCase(() => contract.addEncryptions(batch, proof));
        await expectOnlyUseCase(() => contract.stop());

        // Rules of the use case apply
        await expect(
            test.submit([await test.encrypt(collection, 0, [1n], MAXIMUM + 1n)])
        ).rejects.toThrow('Limit is too high');
        await test.submit([await test.encrypt(collection, 0, [1n])]);
        // It can not receive plain payments
        await expect(
            send(async () => {
                AccountUpdate.createSigned(committee.server).send({
                    to: useCase.address,
                    amount: 1,
                });
            })
        ).rejects.toThrow('Update_not_permitted_access');
    });

    it('Should follow the order of steps', async () => {
        let collection = test.getCollection(1, 1);
        let entry = () => test.encrypt(collection, 0, [1n]);
        await test.start(1, 1);
        await expect(test.start(2, 1)).rejects.toThrow(
            'Collection is not stopped'
        );
        await test.submit([await entry(), await entry()]);
        let early = await test.prove(collection);
        await expect(test.publish(collection, early)).rejects.toThrow();

        // Proven before the collection stops, but included after it.
        // The sender has no other transactions, so only the phase can fail
        let { batch, proof } = await proveBatch([await entry()]);
        let late = await Mina.transaction(committee.owner, () =>
            test.useCase.submit(batch, proof)
        );
        await late.prove();
        await test.stop();
        await expect(late.sign([committee.owner.key]).send()).rejects.toThrow(
            /app_state_precondition/
        );
        await expect(test.submit([await entry()])).rejects.toThrow();
        await expect(test.stop()).rejects.toThrow();

        await test.publish(collection, early);
        await expect(test.publish(collection, early)).rejects.toThrow();
        await expect(test.submit([await entry()])).rejects.toThrow();
    });

    it('Should not queue anything before the start', async () => {
        // Rejected actions stay in the archive of the local network, which
        // would confuse other steps
        let entry = await test.encrypt(test.getCollection(1, 1), 0, [1n]);
        await expect(test.submit([entry])).rejects.toThrow();
        await expect(test.stop()).rejects.toThrow();
    });

    it('Should only use reserved keys, once', async () => {
        let { contract } = test;
        // Reserved for another customer, or not at all
        await expect(test.start(0, 1)).rejects.toThrow();
        expect(() => test.getNextKey(4)).toThrow('Key is not reserved');
        for (let groups of [0, MAX_GROUPS + 1])
            await expect(test.start(1, groups)).rejects.toThrow(
                'Incorrect number of groups'
            );
        let valid = test.getNextKey(1);
        let use = (changes: Partial<NextKey>) =>
            send(() =>
                test.useCase.start(
                    Field(1),
                    new NextKey({ ...valid, ...changes })
                )
            );
        await expect(use({ committee: committee.server })).rejects.toThrow();
        await expect(
            use({
                key: new ReservedKey({
                    ...valid.key,
                    publicKey: Group.generator,
                }),
            })
        ).rejects.toThrow('Incorrect key');

        // A collection without enough entries is given up, with its key
        let collection = await test.start(2, 1);
        await test.submit([await test.encrypt(collection, 0, [1n])]);
        await test.stop();
        await expect(test.prove(collection)).rejects.toThrow();
        for (let key of [1, 2])
            await expect(test.start(key, 1)).rejects.toThrow(
                'Key is already used'
            );
        await test.start(3, 1);
        expect(contract.nextKey.get()).toEqual(Field(4));
    });

    it('Should require a request contract that reads its tallies', async () => {
        let other = await TestRequester.create(registry, createRequest(), {
            slot: 7,
        });
        await committee.reserve(other.request.contract.address, 1, [
            committee.owner.key,
        ]);
        await expect(other.start(4, 1)).rejects.toThrow(
            /app_state_precondition/
        );
    });

    it('Should only publish the total of the whole queue', async () => {
        let { contract } = test;
        // Entries of a collection that was given up
        let old = await test.start(1, 1);
        await test.submit([
            await test.encrypt(old, 0, [1n]),
            await test.encrypt(old, 0, [1n]),
        ]);
        await test.stop();
        let oldTotal = await test.prove(old);

        let collection = await test.start(2, 1);
        for (let value of [1n, 2n, 3n])
            await test.submit([
                await test.encrypt(collection, 0, [value]),
                await test.encrypt(collection, 0, [value]),
            ]);
        await test.stop();
        let valid = await test.prove(collection);
        let { start, queue, submissions, isStopped } = await fetchSubmissions(
            contract.address,
            collection.hash()
        );
        expect(isStopped).toEqual(true);
        expect(submissions.length).toEqual(3);

        let proveSome = async (from: number, to: number, isHidden = false) => {
            let sums = new QueueSum(queue);
            submissions.slice(0, from).forEach((e) => sums.add(e));
            // Pretend that the queue starts later
            if (isHidden) sums = new QueueSum(sums.state.actionState);
            let sumProof = await proveSum(sums, submissions.slice(from, to));
            let { proof } = await proveTotal(sums, { minimum: 2, groups: 1 });
            return { start, sumProof, totalProof: proof };
        };
        // The network accepts the latest 5 action states
        for (let to of [1, 2])
            await expect(
                test.publish(collection, await proveSome(0, to))
            ).rejects.toThrow();
        await expect(
            test.publish(collection, await proveSome(1, 3))
        ).rejects.toThrow('Sums do not start from zero');
        let hidden = await proveSome(1, 3, true);
        for (let state of [
            start,
            queue,
            hidden.sumProof.publicInput.actionState,
        ])
            await expect(
                test.publish(collection, { ...hidden, start: state })
            ).rejects.toThrow('Incorrect start of the queue');

        await expect(test.publish(old, oldTotal)).rejects.toThrow();
        await expect(test.publish(collection, oldTotal)).rejects.toThrow();
        await expect(
            test.publish(test.getCollection(2, 2), valid)
        ).rejects.toThrow();
        // The minimum is a setting, the server can not choose it
        await expect(
            test.publish(
                collection,
                await test.prove(collection, { minimum: 1 })
            )
        ).rejects.toThrow();
        await test.publish(collection, valid);
        expect(contract.tally.get()).toEqual(
            Tally.from(2, valid.total).hash(test.request.contract.address)
        );
    });
});
