import { Field, Gadgets, Provable, Scalar } from 'o1js';

export { ScalarLimbs, Share, splitScalar, evaluateShare };
export { splitScalarHint, evaluateShareHint };

/**
 * Secret polynomials live in the scalar field (order q) while circuits work in
 * the smaller base field (order p). Scalars are handled as three 88-bit limbs.
 */
const q = Scalar.ORDER;
const LIMB = 88n;
const LIMB_SIZE = 1n << LIMB;
const toLimbs = (x: bigint): [bigint, bigint, bigint] => [
    x % LIMB_SIZE,
    (x >> LIMB) % LIMB_SIZE,
    x >> (2n * LIMB),
];
const Q_LIMBS = toLimbs(q);

/**
 * o1js represents a scalar s by t = s - 2^255 mod q
 */
const SHIFT_LIMBS = toLimbs((1n << 255n) % q);

/**
 * Carries can be negative, so they are stored with an offset
 */
const CARRY_OFFSET = 1n << 80n;

/**
 * Limbs of a representative of a scalar (mod q), not necessarily below q
 */
type ScalarLimbs = [Field, Field, Field];

/**
 * A share value = lo + hi * 2^176 (mod q), with lo < 2^176 and hi < 2^88
 */
type Share = { lo: Field; hi: Field };

type Hint = (...args: bigint[]) => bigint[];

const splitScalarHint: Hint = (high254) => [
    high254 % (1n << 87n),
    (high254 >> 87n) % LIMB_SIZE,
    high254 >> 175n,
];

/**
 * Split a scalar into limbs that represent it modulo q
 * @param scalar Scalar
 * @param hint Prover's computation, only replaced to test forged witnesses
 */
function splitScalar(scalar: Scalar, hint = splitScalarHint): ScalarLimbs {
    let [h0, t1, t2] = Provable.witness(Provable.Array(Field, 3), () =>
        hint(scalar.high254.toBigInt()).map((e) => Field(e))
    );
    // h0, t1 < 2^88 and t2 < 2^79
    Gadgets.multiRangeCheck([h0, t1, t2.mul(1n << 9n).seal()]);
    // Both sides are smaller than p, so this also holds for integers
    h0.add(t1.mul(1n << 87n))
        .add(t2.mul(1n << 175n))
        .assertEquals(scalar.high254);
    return [
        scalar.lowBit.toField().add(h0.mul(2)).add(SHIFT_LIMBS[0]).seal(),
        t1.add(SHIFT_LIMBS[1]).seal(),
        t2.add(SHIFT_LIMBS[2]).seal(),
    ];
}

const evaluateShareHint: Hint = (v0, v1, v2) => {
    let value = v0 + (v1 << LIMB) + (v2 << (2n * LIMB));
    let quotient = value / q;
    let [f0, f1, f2] = toLimbs(value % q);
    let carry0 = (v0 - quotient * Q_LIMBS[0] - f0) >> LIMB;
    let carry1 = (v1 - quotient * Q_LIMBS[1] - f1 + carry0) >> LIMB;
    return [f0, f1, f2, carry0 + CARRY_OFFSET, carry1 + CARRY_OFFSET, quotient];
};

/**
 * Evaluate a polynomial at a small public point, modulo q.
 * Powers of x are exact constants, so only one reduction is needed.
 * Supports x^(degree) < 2^61, which covers 20 members and a threshold of 15.
 * @param coefficients Coefficients' limbs, starting from the constant term
 * @param x Evaluation point
 * @param hint Prover's computation, only replaced to test forged witnesses
 */
function evaluateShare(
    coefficients: ScalarLimbs[],
    x: number,
    hint = evaluateShareHint
): Share {
    let powers = coefficients.map((_, k) => BigInt(x) ** BigInt(k));
    if (powers[powers.length - 1] >= 1n << 61n)
        throw new Error('Evaluation point is too large!');
    let [v0, v1, v2] = [0, 1, 2].map((limb) =>
        coefficients
            .reduce((sum, e, k) => sum.add(e[limb].mul(powers[k])), Field(0))
            .seal()
    );
    let [f0, f1, f2, c0, c1, quotient] = Provable.witness(
        Provable.Array(Field, 6),
        () =>
            hint(v0.toBigInt(), v1.toBigInt(), v2.toBigInt()).map((e) =>
                Field(e)
            )
    );
    Gadgets.multiRangeCheck([f0, f1, f2]);
    Gadgets.multiRangeCheck([c0, c1, quotient]);

    // value = quotient * q + f, limb by limb. All terms are below 2^178,
    // so no equation can wrap around p
    let carry0 = c0.sub(CARRY_OFFSET);
    let carry1 = c1.sub(CARRY_OFFSET);
    v0.sub(quotient.mul(Q_LIMBS[0]))
        .sub(f0)
        .assertEquals(carry0.mul(LIMB_SIZE));
    v1.sub(quotient.mul(Q_LIMBS[1]))
        .sub(f1)
        .add(carry0)
        .assertEquals(carry1.mul(LIMB_SIZE));
    v2.sub(quotient.mul(Q_LIMBS[2])).sub(f2).add(carry1).assertEquals(0);

    return { lo: f0.add(f1.mul(LIMB_SIZE)).seal(), hi: f2 };
}
