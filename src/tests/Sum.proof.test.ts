import {
    Field,
    Group,
    PrivateKey,
    Provable,
    Reducer,
    Scalar,
    ZkProgram,
    setBackend,
    verify,
} from 'o1js';
import {
    Collection,
    ENTRIES_PER_BATCH,
    MAX_GROUPS,
    EncryptionBatch,
    QueueSum,
    SumProgram,
    SumProof,
    SumState,
    Tally,
    TotalProgram,
    TotalProof,
    mergeSums,
    proveSum,
    proveTotal,
    range,
    verifyTotal,
} from '../index.js';
import { createEntry } from './helpers/entry.js';

describe('Sum with proofs', () => {
    const publicKey = Group.generator.scale(Scalar.random());
    const start = Reducer.initialActionState;
    const createSubmission = (size: number) =>
        EncryptionBatch.from(
            range(size).map((i) => ({
                entry: createEntry(publicKey, (i * 5) % MAX_GROUPS, [i]),
                limits: { minimum: Field(0), maximum: Field(0) },
            }))
        ).submission;

    // Verifies a total the same way as a contract
    const Verifier = ZkProgram({
        name: 'dkg-test-total-verifier',
        publicOutput: Provable.Array(Field, 4),
        methods: {
            check: {
                privateInputs: [Collection, SumProof, TotalProof],
                async method(
                    collection: Collection,
                    sum: SumProof,
                    total: TotalProof
                ) {
                    let result = verifyTotal(collection, sum, total);
                    return {
                        publicOutput: [
                            result.start,
                            result.end,
                            result.minimum,
                            result.tally.hash(collection.account),
                        ],
                    };
                },
            },
        },
    });

    let key: string;

    beforeAll(async () => {
        setBackend('native');
        key = (await SumProgram.compile()).verificationKey.data;
        await TotalProgram.compile();
        await Verifier.compile();
    });

    it('Should prove the total of a queue', async () => {
        let submissions = [ENTRIES_PER_BATCH, 1, 14].map(createSubmission);
        let queue = new QueueSum(start);
        let second = new QueueSum(start);
        submissions.slice(0, 2).forEach((e) => second.add(e));

        // One proof on its own, one that continues it, and one that is merged
        let first = await proveSum(queue, submissions.slice(0, 2));
        let merged = await mergeSums(
            first,
            await proveSum(second, submissions.slice(2))
        );
        let { proof, total } = await proveTotal(second, {
            minimum: 1,
            groups: MAX_GROUPS,
        });
        let collection = new Collection({
            account: PrivateKey.random().toPublicKey(),
            key: Field(3),
            publicKey,
            groups: Field(MAX_GROUPS),
        });
        let { proof: verified } = await Verifier.check(
            collection,
            merged,
            proof
        );
        expect(verified.publicOutput).toEqual([
            start,
            second.state.actionState,
            Field(1),
            Tally.from(collection.key, total).hash(collection.account),
        ]);

        // A valid proof for a different statement
        expect(await verify(first, key)).toEqual(true);
        let forged = new SumProof({
            ...first,
            publicOutput: new SumState({
                ...first.publicOutput,
                actionState: Field(1),
            }),
        });
        expect(await verify(forged, key)).toEqual(false);
        await expect(mergeSums(forged, first)).rejects.toThrow();
        await expect(
            Verifier.check(collection, forged, proof)
        ).rejects.toThrow();
    });
});
