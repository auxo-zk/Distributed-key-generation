import {
    Field,
    Group,
    Poseidon,
    Provable,
    PublicKey,
    Scalar,
    Struct,
    TokenId,
    ZkProgram,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { BATCH_SIZE, INST_LIMITS } from '../constants.js';
import { evaluateShare, splitScalar } from '../libs/share.js';
import { Committee } from '../storages/CommitteeStorage.js';

export {
    calculateSessionId,
    Dealing,
    DealingInput,
    DealingSecrets,
    computeDealing,
    decryptShares,
    DealingProgram,
    DealingProof,
};

const { MEMBER, THRESHOLD } = INST_LIMITS;

/**
 * Identify a batch, so that dealings can not be reused in another batch
 * or by another committee
 */
function calculateSessionId(
    address: PublicKey,
    session: Field,
    tokenId = TokenId.default
): Field {
    return Poseidon.hashWithPrefix('dkg-session', [
        ...address.toFields(),
        tokenId,
        session,
    ]);
}

/**
 * One-time pads shared with a member, two for each key
 * @param point Diffie-Hellman point between the dealer's nonce and the member
 */
function createPads(
    input: { session: Field; dealer: Field },
    member: number,
    nonce: Group,
    point: Group
): (key: number) => [Field, Field] {
    let seed = Poseidon.hashWithPrefix('dkg-pad-seed', [
        input.session,
        input.dealer,
        nonce.x,
        nonce.y,
        point.x,
        point.y,
    ]);
    return (key) => {
        let [lo, hi] = Poseidon.update(Poseidon.initialState(), [
            seed,
            Field(key * MEMBER + member),
        ]);
        return [lo, hi];
    };
}

/**
 * A member's contribution to all keys of a batch
 */
class Dealing extends Struct({
    session: Field,
    committeeHash: Field,
    dealer: Field,
    // Nonce of each member's encryption
    U: Provable.Array(Group, MEMBER),
    // Commitments of coefficients: [key * THRESHOLD + coefficient]
    C: Provable.Array(Group, BATCH_SIZE * THRESHOLD),
    // Encrypted shares: [2 * (key * MEMBER + member)] and the next one
    c: Provable.Array(Field, 2 * BATCH_SIZE * MEMBER),
}) {
    hash(): Field {
        return Poseidon.hashWithPrefix('dkg-dealing', Dealing.toFields(this));
    }

    getCommitment(key: number, coefficient: number): Group {
        return this.C[key * THRESHOLD + coefficient];
    }
}

class DealingInput extends Struct({
    session: Field,
    committeeHash: Field,
    dealer: Field,
}) {}

class DealingSecrets extends Struct({
    // Secret key of the dealer
    secretKey: Scalar,
    // Coefficients of secret polynomials: [key * THRESHOLD + coefficient]
    coefficients: Provable.Array(Scalar, BATCH_SIZE * THRESHOLD),
    // One nonce for each member
    nonces: Provable.Array(Scalar, MEMBER),
}) {
    /**
     * Must be generated again for every dealing
     */
    static random(secretKey: Scalar): DealingSecrets {
        return new DealingSecrets({
            secretKey,
            coefficients: [...Array(BATCH_SIZE * THRESHOLD)].map(() =>
                Scalar.random()
            ),
            nonces: [...Array(MEMBER)].map(() => Scalar.random()),
        });
    }
}

/**
 * Create a dealing, and prove that:
 * - the dealer knows the secret key of the claimed position in the committee
 * - encrypted shares are evaluations of the committed polynomials
 * - every active member can decrypt its shares
 * - unused positions are empty
 */
function computeDealing(
    input: DealingInput,
    committee: Committee,
    secrets: DealingSecrets
): Dealing {
    let { members, coefficients } = committee.assertValid();
    committee.hash().assertEquals(input.committeeHash, 'Incorrect committee');
    Group.generator
        .scale(secrets.secretKey)
        .assertEquals(
            committee.getKey(input.dealer, members),
            'Incorrect secret key of the dealer'
        );

    let U: Group[] = [];
    let pads: ReturnType<typeof createPads>[] = [];
    for (let j = 0; j < MEMBER; j++) {
        // Unused positions have no key, the generator is only a placeholder
        let key = Provable.if(
            members[j].equals(1),
            Group,
            committee.keys[j],
            Group.generator
        );
        let nonce = Group.generator.scale(secrets.nonces[j]);
        U.push(Utils.maskPoint(members[j], nonce));
        pads.push(createPads(input, j, nonce, key.scale(secrets.nonces[j])));
    }

    let C: Group[] = [];
    let c: Field[] = [];
    for (let i = 0; i < BATCH_SIZE; i++) {
        let polynomial = secrets.coefficients.slice(
            i * THRESHOLD,
            (i + 1) * THRESHOLD
        );
        polynomial.forEach((e, k) =>
            C.push(Utils.maskPoint(coefficients[k], Group.generator.scale(e)))
        );
        // Coefficients from T are exactly zero
        let limbs = polynomial.map((e, k) => {
            let [l0, l1, l2] = splitScalar(e);
            return [l0, l1, l2].map((l) => l.mul(coefficients[k]).seal()) as [
                Field,
                Field,
                Field
            ];
        });
        for (let j = 0; j < MEMBER; j++) {
            let { lo, hi } = evaluateShare(limbs, j + 1);
            let [padLo, padHi] = pads[j](i);
            c.push(
                lo.add(padLo).mul(members[j]).seal(),
                hi.add(padHi).mul(members[j]).seal()
            );
        }
    }

    return new Dealing({
        session: input.session,
        committeeHash: input.committeeHash,
        dealer: input.dealer,
        U,
        C,
        c,
    });
}

/**
 * Decrypt a member's shares from a dealing whose proof was verified
 * @returns One share for each key of the batch
 */
function decryptShares(
    dealing: Dealing,
    member: number,
    secretKey: Scalar
): Scalar[] {
    let nonce = dealing.U[member];
    // A dealer can choose a zero nonce, which o1js can not scale outside of circuits
    let point = nonce.isZero().toBoolean() ? nonce : nonce.scale(secretKey);
    let pads = createPads(dealing, member, nonce, point);
    return [...Array(BATCH_SIZE).keys()].map((key) => {
        let index = 2 * (key * MEMBER + member);
        let [padLo, padHi] = pads(key);
        let lo = dealing.c[index].sub(padLo).toBigInt();
        let hi = dealing.c[index + 1].sub(padHi).toBigInt();
        if (lo >= 1n << 176n || hi >= 1n << 88n)
            throw new Error('Can not decrypt the share!');
        return Scalar.from(lo + (hi << 176n));
    });
}

/**
 * The public output is the hash of the dealing
 */
const DealingProgram = ZkProgram({
    name: 'dkg-dealing',
    publicInput: DealingInput,
    publicOutput: Field,
    methods: {
        deal: {
            privateInputs: [Committee, DealingSecrets],
            async method(
                input: DealingInput,
                committee: Committee,
                secrets: DealingSecrets
            ) {
                return {
                    publicOutput: computeDealing(
                        input,
                        committee,
                        secrets
                    ).hash(),
                };
            },
        },
    },
});

class DealingProof extends ZkProgram.Proof(DealingProgram) {}
