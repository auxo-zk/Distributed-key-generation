import {
    AccountUpdate,
    Bool,
    Field,
    Group,
    Mina,
    PrivateKey,
    Scalar,
    UInt32,
    initializeBindings,
    setBackend,
} from 'o1js';
import {
    BatchRecord,
    CHUNK_SIZE,
    ChunkPoints,
    CombinationProgram,
    CombinationProof,
    Decryption,
    DecryptionProgram,
    DecryptionProof,
    DecryptionResult,
    KeyTree,
    QueueProgram,
    RequestContract,
    RequestRegistryContract,
    ReservationRecord,
    Response,
    ResponseProgram,
    Committee,
    STATE_INDEX,
    Tally,
    computeResponse,
    getRequestVerificationKey,
} from '../index.js';
import { TestCommittee, TestRegistry, range } from './helpers/committee.js';
import {
    Requester,
    TestRequest,
    TestRequestRegistry,
    encryptTotal,
} from './helpers/request.js';

/**
 * Decrypt a tally with real proofs. The committee is only a prepared state,
 * its own proofs are tested separately due to memory limits.
 */
describe('RequestContract with proofs', () => {
    const N = 3;
    const T = 2;
    const coefficients = range(T).map(() => Scalar.random().toBigInt());
    const shares = range(N).map((e) =>
        Scalar.from(
            (coefficients[0] + coefficients[1] * BigInt(e + 1)) % Scalar.ORDER
        )
    );
    const publicKey = Group.generator.scale(Scalar.from(coefficients[0]));
    const keys = new KeyTree([
        [publicKey, ...shares.map((e) => Group.generator.scale(e))],
    ]);
    let committee: TestCommittee;

    /**
     * Create an account by signature, with a prepared state
     */
    const prepare = (key: PrivateKey, state: { [index: number]: Field }) =>
        committee.send(async () => {
            AccountUpdate.fundNewAccount(committee.server);
            let update = AccountUpdate.createSigned(key.toPublicKey());
            for (let [index, value] of Object.entries(state))
                AccountUpdate.setValue(
                    update.body.update.appState[Number(index)],
                    value
                );
        }, [key]);

    beforeAll(async () => {
        // All programs need more than the 4 GB available to WebAssembly
        setBackend('native');
        await initializeBindings();
        // Proving time doubles from 2^15 rows
        for (let program of [
            ResponseProgram,
            QueueProgram,
            CombinationProgram,
            DecryptionProgram,
            RequestContract,
        ])
            for (let { rows } of Object.values(await program.analyzeMethods()))
                expect(rows).toBeLessThan(2 ** 15);
        await ResponseProgram.compile();
        await QueueProgram.compile();
        await CombinationProgram.compile();
        await DecryptionProgram.compile();
        let { verificationKey } = await RequestContract.compile();
        // Otherwise, run scripts/updateVerificationKeys.ts
        let approved = getRequestVerificationKey();
        expect(verificationKey.hash).toEqual(approved.hash);
        expect(verificationKey.data).toEqual(approved.data);
        await RequestRegistryContract.compile();
        await Requester.compile();

        let network = await Mina.LocalBlockchain({ proofsEnabled: true });
        Mina.setActiveInstance(network);
        committee = new TestCommittee(new TestRegistry(network));
        network.setGlobalSlot(committee.slot);
        committee.committee = Committee.fromKeys(
            T,
            range(N).map(() => Group.generator.scale(Scalar.random()))
        );
    });

    it('Should decrypt a tally', async () => {
        let { registry, storage } = committee;
        registry.storage.append(committee.contract.address);
        await prepare(registry.key, { 0: registry.storage.root });
        let test = await TestRequest.create(
            await TestRequestRegistry.create(committee),
            shares.map((e) => [e]),
            keys
        );
        storage.addBatch(
            new BatchRecord({
                session: Field(1),
                committeeHash: committee.committee.hash(),
                dealers: Field(1),
                keyRoot: keys.getRoot(),
            }),
            keys
        );
        storage.addReservation(
            new ReservationRecord({
                customer: test.contract.address,
                firstKey: UInt32.zero,
                count: UInt32.one,
            })
        );
        await prepare(committee.key, {
            [STATE_INDEX.BATCHES_ROOT]: storage.batchesRoot,
            [STATE_INDEX.RESERVATIONS_ROOT]: storage.reservationsRoot,
        });

        let total = encryptTotal(publicKey, CHUNK_SIZE + 1, [
            { 0: 3n, [CHUNK_SIZE]: 1n },
            { 0: 4n, 143: 900n },
        ]);
        let tally = Tally.from(0, total);
        await test.publish(tally);
        await test.open(tally);
        for (let member of [2, 0])
            for (let chunk of [0, 1]) await test.respond(member, chunk, total);
        let { proof, values } = await test.prove(total);
        let result = values.toValues();
        expect([0, 1, 143, 144].map((e) => result[e])).toEqual([
            7n,
            0n,
            900n,
            1n,
        ]);

        // Results can not be changed
        let forged = new DecryptionProof({
            proof: proof.proof,
            maxProofsVerified: 2,
            publicInput: undefined,
            publicOutput: new Decryption({
                ...proof.publicOutput,
                values: total.hashesOfR,
            }),
        });
        await expect(test.finalize(forged, values)).rejects.toThrow();

        await test.finalize(proof, values);
        expect(test.contract.recordsRoot.get()).toEqual(test.storage.root);
        await committee.send(() =>
            test.requester.read(tally, test.storage.getResult(0, values, 2))
        );
        expect(test.requester.result.get()).toEqual(
            DecryptionResult.hashValues(values, 2).hash()
        );
    });

    it('Should reject coefficients that are not small', async () => {
        // Coefficients of members 0 and 2 are 3/2 and -1/2
        let total = encryptTotal(publicKey, 1, [{ 0: 5n }]);
        let response = new Response({
            request: Field(1),
            member: Field(0),
            chunk: Field(0),
            points: computeResponse(total.R[0], shares[0]),
        });
        let add = async (denominator: number, coefficient: Field) => {
            let { proof } = await CombinationProgram.start(
                Field(1),
                Field(0),
                Field(0b101),
                Field(denominator),
                total.M[0]
            );
            let points = total.M[0].points.map((e, i) =>
                i === 0 ? e.scale(Scalar.from(denominator)) : e
            );
            return CombinationProgram.add(
                proof as CombinationProof,
                new ChunkPoints({ points }),
                response,
                coefficient,
                Bool(false)
            );
        };
        await add(2, Field(3));
        // Correct for field elements, but not for integers
        await expect(add(1, Field(3).div(2))).rejects.toThrow();
    });
});
