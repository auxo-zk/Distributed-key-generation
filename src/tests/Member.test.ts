import { AccountUpdate, Field, Group, Mina, PrivateKey, Scalar } from 'o1js';
import {
    BatchTask,
    CONFIRMATION_DELAY,
    ChunkPoints,
    CombinationProgram,
    Committee,
    CommitteeContract,
    DealingProgram,
    DealingSubmission,
    DecryptionProgram,
    EncryptedTotal,
    FoldProgram,
    KeyTree,
    MemberErrorCode,
    QueueProgram,
    RequestContractRecord,
    RegistryStorage,
    RequestTask,
    RequestTaskJSON,
    ResponseProgram,
    ResponseSubmission,
    SettlementProgram,
    Tally,
    getCountedDealings,
} from '../index.js';
import { TestCommittee, WINDOW, range } from './helpers/committee.js';
import {
    createBatchTask,
    createMember,
    createRequestTask,
    transfer,
} from './helpers/member.js';
import {
    TestRequest,
    TestRequestRegistry,
    encryptTotal,
} from './helpers/request.js';

/**
 * Members with data of a server that can be dishonest, without generating
 * proofs
 */
describe('Member', () => {
    const N = 3;
    const T = 2;
    let committee: TestCommittee;
    let registry: TestRequestRegistry;

    const expectError = (call: Promise<unknown>, code: MemberErrorCode) =>
        expect(call).rejects.toMatchObject({ code });

    const receive = (task: BatchTask) => BatchTask.fromJSON(transfer(task));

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
        await committee.setCommittee(N, T);
        await committee.open();
    });

    /**
     * A member deals, and the server sends it
     */
    const deal = async (position: number) => {
        let submission = await createMember(registry, position).deal(
            receive(createBatchTask(committee))
        );
        let { address, dealing, proof } = await DealingSubmission.fromJSON(
            transfer(submission)
        );
        committee.wait(1);
        await committee.send(() =>
            new CommitteeContract(address).deal(dealing, proof)
        );
        return dealing;
    };

    describe('Dealing', () => {
        it('Should only deal for the committee on the network', async () => {
            let member = createMember(registry, 0);
            let task = createBatchTask(committee);

            // The server adds its own key
            let keys = committee.committee.keys.slice(0, N);
            let forged = Committee.fromKeys(T, [
                ...keys,
                Group.generator.scale(Scalar.random()),
            ]);
            await expectError(
                member.deal(
                    receive(new BatchTask(task.address, forged, task.witness))
                ),
                'INCORRECT_DATA'
            );
            // Another account, with or without data
            await expectError(
                member.deal(
                    new BatchTask(committee.server, forged, task.witness)
                ),
                'NOT_REGISTERED'
            );
            let outsider = createMember(registry, 0, PrivateKey.random());
            await expectError(outsider.deal(task), 'NOT_MEMBER');

            committee.wait(WINDOW + 10);
            await expectError(member.deal(task), 'NOT_OPEN');
            await committee.send(() => committee.contract.close());
            await expectError(member.deal(task), 'NOT_OPEN');
        });

        it('Should reject data with a wrong length', async () => {
            let json = transfer(createBatchTask(committee));
            json.committee.keys.pop();
            expect(() => BatchTask.fromJSON(json)).toThrow('Incorrect length');
        });

        it('Should report accounts that can not be read', async () => {
            let member = createMember(
                {
                    committee,
                    contract: registry.contract,
                } as TestRequestRegistry,
                0
            );
            let task = createBatchTask(committee);
            Mina.setActiveInstance(
                await Mina.LocalBlockchain({ proofsEnabled: false })
            );
            await expectError(member.deal(task), 'NETWORK');
        });
    });

    describe('Response', () => {
        let actions: Field[][];
        let session: Field;
        let keys: KeyTree;
        let test: TestRequest;
        let total: EncryptedTotal;

        beforeEach(async () => {
            for (let position of [0, 2]) await deal(position);
            // Only the first dealing of a member counts
            await deal(2);
            await committee.close();
            ({ session } = committee);
            actions = await committee.fetchActions();
            let settlement = await committee.settle(actions);
            keys = settlement.keys!;
            await committee.finalize(settlement.proof, keys);

            // Members do not need any secret of the test
            test = await TestRequest.create(registry, [], keys);
            await committee.reserve(test.contract.address, 7, [
                committee.owner.key,
            ]);
            total = encryptTotal(keys.publicKeys[3], 145, [
                { 0: 3n, 144: 5n },
                { 0: 4n },
            ]);
            let tally = Tally.from(3, total);
            await test.publish(tally);
            await test.open(tally);
        });

        const createTask = (member: number) =>
            createRequestTask(test, member, total, session, actions);

        const respond = (
            member: number,
            change: (json: RequestTaskJSON) => void = () => undefined,
            chunk = 0
        ) => {
            let json = transfer(createTask(member));
            change(json);
            return createMember(registry, member).respond(
                RequestTask.fromJSON(json),
                chunk
            );
        };

        it('Should give the correct result', async () => {
            expect(
                getCountedDealings(
                    { session, committee: committee.committee },
                    actions
                ).map((e) => Number(e.dealer))
            ).toEqual([0, 2]);
            // Responses are possible later than the opening
            await expectError(respond(0), 'TOO_EARLY');
            committee.wait(CONFIRMATION_DELAY + 5);
            // Member 1 has not dealt
            for (let member of [1, 2])
                for (let chunk of range(total.chunks)) {
                    let { points, proof } = await ResponseSubmission.fromJSON(
                        transfer(await respond(member, undefined, chunk))
                    );
                    await test.submit(points, proof);
                }
            let { proof, values } = await test.prove(total);
            let result = values.toValues();
            expect([0, 1, 144].map((e) => result[e])).toEqual([7n, 0n, 5n]);
            await test.finalize(proof, values);
            await expectError(respond(0), 'NOT_OPEN');
        });

        it('Should only decrypt the total on the network', async () => {
            committee.wait(CONFIRMATION_DELAY + 5);
            // Points of a single user
            let single = encryptTotal(keys.publicKeys[3], 145, [{ 0: 3n }]);
            await expectError(
                respond(0, (json) => {
                    json.points = single.R.map((e) => ChunkPoints.toJSON(e));
                }),
                'INCORRECT_DATA'
            );
            await expectError(
                respond(0, (json) => json.points.pop()),
                'INCORRECT_DATA'
            );
            await expect(respond(0, undefined, 2)).rejects.toThrow(
                'Incorrect chunk'
            );
            // An account that is not created by the registry
            let key = PrivateKey.random();
            await committee.send(async () => {
                AccountUpdate.fundNewAccount(committee.server);
                AccountUpdate.createSigned(key.toPublicKey());
            }, [key]);
            let forged = new RegistryStorage(
                RequestContractRecord.calculateLeaf
            );
            forged.append(key.toPublicKey());
            let member = createMember(registry, 0);
            await expectError(
                member.respond(
                    new RequestTask({
                        ...createTask(0),
                        address: key.toPublicKey(),
                        witness: forged.getAccountWitness(key.toPublicKey()),
                    }),
                    0
                ),
                'NOT_REGISTERED'
            );

            committee.wait(WINDOW);
            await expectError(respond(0), 'NOT_OPEN');
        });

        it('Should only use correct dealings', async () => {
            committee.wait(CONFIRMATION_DELAY + 5);
            await expectError(
                respond(0, (json) => json.dealings.pop()),
                'INCORRECT_SHARE'
            );
            await expectError(
                respond(0, (json) => json.dealings.push(json.dealings[0])),
                'INCORRECT_SHARE'
            );
            // The share is not in the valid range, or is another one
            for (let value of ['1', undefined])
                await expectError(
                    respond(0, ({ dealings: [{ c }] }) => {
                        // Key 3, member 0
                        let index = 2 * 3 * 20;
                        c[index] = value ?? `${BigInt(c[index]) + 1n}`;
                    }),
                    'INCORRECT_SHARE'
                );
            // Points that are not on the curve
            await expect(
                (async () =>
                    respond(0, ({ dealings: [{ U }] }) => {
                        U[0] = { x: '1', y: '1' };
                    }))()
            ).rejects.toThrow('not a valid group element');
            // Public share of another member
            let { keyWitness } = transfer(createTask(1));
            await expectError(
                respond(0, (json) => {
                    json.keyWitness = keyWitness;
                }),
                'INCORRECT_DATA'
            );
            let outsider = createMember(registry, 0, PrivateKey.random());
            await expectError(outsider.respond(createTask(0), 0), 'NOT_MEMBER');
        });
    });
});
