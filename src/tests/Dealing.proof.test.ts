import { Field, Provable, Scalar, ZkProgram, verify } from 'o1js';
import { INST_LIMITS } from '../constants.js';
import {
    Dealing,
    DealingInput,
    DealingProgram,
    DealingProof,
    DealingSecrets,
    calculateSessionId,
    computeDealing,
    decryptShares,
} from '../index.js';
import {
    ScalarLimbs,
    evaluateShare,
    evaluateShareHint,
    splitScalar,
    splitScalarHint,
} from '../libs/share.js';
import {
    address,
    createCommittee,
    evaluate,
    range,
} from './helpers/dealing.js';

const { MEMBER, THRESHOLD } = INST_LIMITS;
const p = Field.ORDER;
const q = Scalar.ORDER;

describe('Dealing with proofs', () => {
    // Range checks are only enforced by proofs
    describe('Forged witnesses', () => {
        let splitHint = splitScalarHint;
        let shareHint = evaluateShareHint;
        let coefficients = range(THRESHOLD).map(() => Scalar.random());
        let x = MEMBER;

        const Gadgets = ZkProgram({
            name: 'dkg-share-gadgets',
            publicOutput: Provable.Array(Field, 2),
            methods: {
                evaluate: {
                    privateInputs: [Provable.Array(Scalar, THRESHOLD)],
                    async method(a: Scalar[]) {
                        let limbs: ScalarLimbs[] = a.map((e) =>
                            splitScalar(e, (...args) => splitHint(...args))
                        );
                        let { lo, hi } = evaluateShare(limbs, x, (...args) =>
                            shareHint(...args)
                        );
                        return { publicOutput: [lo, hi] };
                    },
                },
            },
        });

        beforeAll(async () => {
            await Gadgets.compile();
        });

        afterEach(() => {
            splitHint = splitScalarHint;
            shareHint = evaluateShareHint;
        });

        // All equations still hold in the native field, only ranges do not
        const fp = (e: bigint) => ((e % p) + p) % p;
        const inverse = Field(1n << 88n)
            .inv()
            .toBigInt();
        const equationsHold = () =>
            Provable.runAndCheck(async () => {
                await Gadgets.rawMethods.evaluate(
                    Provable.witness(
                        Provable.Array(Scalar, THRESHOLD),
                        () => coefficients
                    )
                );
            });

        it('Should prove the correct share', async () => {
            let { proof } = await Gadgets.evaluate(coefficients);
            expect(await Gadgets.verify(proof)).toEqual(true);
            let [lo, hi] = proof.publicOutput.map((e) => e.toBigInt());
            let expected =
                coefficients.reduce(
                    (sum, e, k) => sum + e.toBigInt() * BigInt(x) ** BigInt(k),
                    0n
                ) % q;
            expect((lo + (hi << 176n)) % q).toEqual(expected);
        });

        it('Should reject a share that is off by one', async () => {
            shareHint = (...args) => {
                let [f0, f1, f2, c0, c1, quotient] = evaluateShareHint(...args);
                return [
                    f0 + 1n,
                    f1,
                    fp(f2 - inverse * inverse),
                    fp(c0 - inverse),
                    fp(c1 - inverse * inverse),
                    quotient,
                ];
            };
            await equationsHold();
            await expect(Gadgets.evaluate(coefficients)).rejects.toThrow();
        });

        it('Should reject a limb that is too large', async () => {
            splitHint = (...args) => {
                let [h0, t1, t2] = splitScalarHint(...args);
                return [h0 + (1n << 88n), fp(t1 - 2n), t2];
            };
            await equationsHold();
            await expect(Gadgets.evaluate(coefficients)).rejects.toThrow();
        });

        it('Should reject a coefficient increased by the field order', async () => {
            splitHint = (high254) => splitScalarHint(high254 + p);
            await equationsHold();
            await expect(Gadgets.evaluate(coefficients)).rejects.toThrow();
        });
    });

    describe('Proof', () => {
        let verificationKey: { data: string; hash: Field };

        beforeAll(async () => {
            let { deal } = await DealingProgram.analyzeMethods();
            // Proving time doubles from 2^15 rows
            expect(deal.rows).toBeLessThan(2 ** 15);
            ({ verificationKey } = await DealingProgram.compile());
        });

        it('Should prove a dealing of the largest committee', async () => {
            let { secretKeys, committee, getInput } = createCommittee(
                MEMBER,
                THRESHOLD
            );
            let input = getInput(7);
            let secrets = DealingSecrets.random(secretKeys[7]);
            let { proof } = await DealingProgram.deal(
                input,
                committee,
                secrets
            );
            let dealing = computeDealing(input, committee, secrets);
            expect(await verify(proof, verificationKey)).toEqual(true);
            expect(proof.publicOutput.toBigInt()).toEqual(
                dealing.hash().toBigInt()
            );

            // The proof can not be used for anything else
            let change = (
                publicInput: DealingInput,
                publicOutput = proof.publicOutput
            ) =>
                verify(
                    new DealingProof({
                        proof: proof.proof,
                        maxProofsVerified: 0,
                        publicInput,
                        publicOutput,
                    }),
                    verificationKey
                );
            expect(await change(input)).toEqual(true);
            for (let changes of [
                { session: calculateSessionId(address, Field(2)) },
                { committeeHash: createCommittee(5, 3).committee.hash() },
                { dealer: Field(8) },
            ])
                expect(
                    await change(new DealingInput({ ...input, ...changes }))
                ).toEqual(false);
            let altered = new Dealing({
                ...dealing,
                c: dealing.c.map((e, i) => (i === 0 ? e.add(1) : e)),
            });
            expect(await change(input, altered.hash())).toEqual(false);
        });

        it('Should handle a small committee and zero secrets', async () => {
            let { secretKeys, committee, getInput } = createCommittee(5, 3);
            let input = getInput(0);
            let secrets = DealingSecrets.random(secretKeys[0]);
            secrets.coefficients[1] = Scalar.from(0);
            secrets.nonces[2] = Scalar.from(0);
            let { proof } = await DealingProgram.deal(
                input,
                committee,
                secrets
            );
            let dealing = computeDealing(input, committee, secrets);
            expect(await verify(proof, verificationKey)).toEqual(true);
            expect(proof.publicOutput.toBigInt()).toEqual(
                dealing.hash().toBigInt()
            );
            for (let j = 0; j < 5; j++)
                expect(
                    decryptShares(dealing, j, secretKeys[j])[0].toBigInt()
                ).toEqual(evaluate(secrets, 0, 3, j + 1));
        });
    });
});
