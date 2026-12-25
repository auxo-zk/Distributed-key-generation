import {
    Field,
    Group,
    PrivateKey,
    Provable,
    Scalar,
    ZkProgram,
    setBackend,
    verify,
} from 'o1js';
import {
    Collection,
    EncryptionBatch,
    EncryptionBatchProgram,
    EncryptionBatchProof,
    EncryptionInput,
    EncryptionProgram,
    EncryptionProof,
    Entry,
    EntryLimits,
    GROUP_SIZE,
    MAX_GROUPS,
    proveBatch,
    proveEncryption,
    range,
} from '../index.js';

describe('Encryption with proofs', () => {
    const collection = new Collection({
        account: PrivateKey.random().toPublicKey(),
        key: Field(3),
        publicKey: Group.generator.scale(Scalar.random()),
        groups: Field(MAX_GROUPS),
    });
    const encrypt = (values: bigint[], group: number, maximum = 10n) =>
        proveEncryption(collection, {
            group,
            values,
            context: Field(group),
            limits: { minimum: 0n, maximum },
        });

    // Verifies a batch the same way as a contract
    const Verifier = ZkProgram({
        name: 'dkg-test-batch-verifier',
        publicInput: Field,
        methods: {
            check: {
                privateInputs: [EncryptionBatch, EncryptionBatchProof],
                async method(
                    hash: Field,
                    batch: EncryptionBatch,
                    proof: EncryptionBatchProof
                ) {
                    batch.verify(hash, proof);
                },
            },
        },
    });

    let key: Awaited<ReturnType<typeof EncryptionProgram.compile>>;

    beforeAll(async () => {
        setBackend('native');
        key = await EncryptionProgram.compile();
        await EncryptionBatchProgram.compile();
        await Verifier.compile();
    });

    it('Should prove and combine encryptions', async () => {
        let encryptions = [
            await encrypt([3n, 0n, 7n], 0),
            await encrypt([], MAX_GROUPS - 1),
            await encrypt([10n], 1),
        ];
        let { batch, proof } = await proveBatch(encryptions);
        let { proof: verified } = await Verifier.check(
            collection.hash(),
            batch,
            proof
        );
        expect(verified.publicInput).toEqual(collection.hash());

        // A valid proof for a different statement
        let { proof: original } = encryptions[0];
        expect(await verify(original, key.verificationKey)).toEqual(true);
        let forged = new EncryptionProof({
            ...original,
            publicInput: new EncryptionInput({
                ...original.publicInput,
                context: Field(9),
            }),
        });
        expect(await verify(forged, key.verificationKey)).toEqual(false);
        await expect(
            proveBatch([{ ...encryptions[0], proof: forged }])
        ).rejects.toThrow();
    });

    // -5 and 15 add up to 10, but only values below 2^64 are allowed
    it('Should reject negative values', async () => {
        let values = range(GROUP_SIZE).map((i) =>
            i === 0 ? Field(-5) : Field(i === 1 ? 15 : 0)
        );
        let randoms = range(GROUP_SIZE).map(() => Scalar.random());
        let entry = new Entry({
            context: Field(0),
            group: Field(0),
            R: randoms.map((e) => Group.generator.scale(e)),
            M: randoms.map((e, i) =>
                Group.generator
                    .scale(values[i])
                    .add(collection.publicKey.scale(e))
            ),
        });
        let input = EncryptionInput.from(
            collection.hash(),
            entry,
            new EntryLimits({ minimum: Field(10), maximum: Field(10) })
        );
        // All other constraints hold, only the range checks do not
        await Provable.runAndCheck(async () => {
            await EncryptionProgram.rawMethods.encrypt(
                Provable.witness(EncryptionInput, () => input),
                Provable.witness(Collection, () => collection),
                Provable.witness(
                    Provable.Array(Field, GROUP_SIZE),
                    () => values
                ),
                Provable.witness(
                    Provable.Array(Scalar, GROUP_SIZE),
                    () => randoms
                )
            );
        });
        await expect(
            EncryptionProgram.encrypt(input, collection, values, randoms)
        ).rejects.toThrow();
    });
});
