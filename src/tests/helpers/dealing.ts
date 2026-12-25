import { Field, Group, PrivateKey, Scalar } from 'o1js';
import { INST_LIMITS } from '../../constants.js';
import {
    DealingInput,
    DealingSecrets,
    Committee,
    calculateSessionId,
} from '../../index.js';

export {
    address,
    calculateSecretKey,
    createCommittee,
    evaluate,
    range,
    session,
    zero,
};

const { THRESHOLD } = INST_LIMITS;
const q = Scalar.ORDER;
const range = (length: number) => [...Array(length).keys()];
const zero = () => Group.from(0, 0);
const address = PrivateKey.random().toPublicKey();
const session = calculateSessionId(address, Field(1));

function createCommittee(N: number, T: number) {
    let secretKeys = range(N).map(() => Scalar.random());
    let committee = Committee.fromKeys(
        T,
        secretKeys.map((e) => Group.generator.scale(e))
    );
    let getInput = (dealer: number) =>
        new DealingInput({
            session,
            committeeHash: committee.hash(),
            dealer: Field(dealer),
        });
    return { secretKeys, committee, getInput };
}

/**
 * Exact shares, independent from the circuit
 */
function evaluate(secrets: DealingSecrets, key: number, T: number, x: number) {
    return (
        range(T).reduce(
            (sum, k) =>
                sum +
                secrets.coefficients[key * THRESHOLD + k].toBigInt() *
                    BigInt(x) ** BigInt(k),
            0n
        ) % q
    );
}

/**
 * Recover a secret from shares of members, by interpolating at zero
 */
function calculateSecretKey(members: number[], shares: Scalar[]): Scalar {
    let result = Scalar.from(0);
    members.forEach((i, position) => {
        let term = shares[position];
        members.forEach((j) => {
            // Member j holds the share at j + 1
            if (j !== i)
                term = term.mul(Scalar.from(j + 1).div(Scalar.from(j - i)));
        });
        result = result.add(term);
    });
    return result;
}
