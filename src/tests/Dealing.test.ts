import { Field, Group, PrivateKey, Provable, PublicKey, Scalar } from 'o1js';
import { BATCH_SIZE, INST_LIMITS } from '../constants.js';
import {
    DealingInput,
    DealingSecrets,
    Committee,
    calculateSessionId,
    computeDealing,
    decryptShares,
} from '../index.js';
import {
    address,
    createCommittee,
    evaluate,
    calculateSecretKey,
    range,
    session,
    zero,
} from './helpers/dealing.js';

const { MEMBER, THRESHOLD } = INST_LIMITS;

/**
 * Check constraints without a proof. Range checks are NOT covered.
 */
function check(
    input: DealingInput,
    committee: Committee,
    secrets: DealingSecrets
) {
    return Provable.runAndCheck(() => {
        computeDealing(
            Provable.witness(DealingInput, () => input),
            Provable.witness(Committee, () => committee),
            Provable.witness(DealingSecrets, () => secrets)
        );
    });
}

describe('Dealing', () => {
    describe('Encrypted shares', () => {
        it.each([
            [1, 1],
            [5, 3],
            [20, 1],
            [MEMBER, THRESHOLD],
        ])('Should be correct with N = %i, T = %i', (N, T) => {
            let { secretKeys, committee, getInput } = createCommittee(N, T);
            let dealer = N - 1;
            let secrets = DealingSecrets.random(secretKeys[dealer]);
            let dealing = computeDealing(getInput(dealer), committee, secrets);
            let shares = secretKeys.map((e, j) => decryptShares(dealing, j, e));

            for (let i = 0; i < BATCH_SIZE; i++) {
                for (let j = 0; j < N; j++)
                    expect(shares[j][i].toBigInt()).toEqual(
                        evaluate(secrets, i, T, j + 1)
                    );
                // The last T members can recover the committed secret
                let ids = range(T).map((e) => N - 1 - e);
                let secret = calculateSecretKey(
                    ids,
                    ids.map((e) => shares[e][i])
                );
                expect(
                    Group.generator
                        .scale(secret)
                        .equals(dealing.getCommitment(i, 0))
                        .toBoolean()
                ).toEqual(true);
                for (let k = T; k < THRESHOLD; k++)
                    expect(
                        dealing.getCommitment(i, k).equals(zero()).toBoolean()
                    ).toEqual(true);
            }
            for (let j = N; j < MEMBER; j++)
                expect(dealing.U[j].equals(zero()).toBoolean()).toEqual(true);
        });

        it('Should not be readable by another member', () => {
            let { secretKeys, committee, getInput } = createCommittee(5, 3);
            let dealing = computeDealing(
                getInput(0),
                committee,
                DealingSecrets.random(secretKeys[0])
            );
            expect(() => decryptShares(dealing, 1, secretKeys[2])).toThrow();
        });

        it('Should be bound to the committee and the session', () => {
            let ids = [
                session,
                calculateSessionId(address, Field(2)),
                calculateSessionId(PrivateKey.random().toPublicKey(), Field(1)),
                calculateSessionId(
                    PublicKey.from({
                        x: address.x,
                        isOdd: address.isOdd.not(),
                    }),
                    Field(1)
                ),
            ].map((e) => e.toString());
            expect(new Set(ids).size).toEqual(ids.length);
        });
    });

    describe('Constraints', () => {
        let { secretKeys, committee, getInput } = createCommittee(5, 3);
        let secrets = (dealer: number) =>
            DealingSecrets.random(secretKeys[dealer]);
        let withCommittee = (changes: Partial<Committee>) => {
            let changed = new Committee({ ...committee, ...changes });
            let input = new DealingInput({
                ...getInput(0),
                committeeHash: changed.hash(),
            });
            return check(input, changed, secrets(0));
        };
        let replaceKey = (index: number, key: Group) =>
            committee.keys.map((e, i) => (i === index ? key : e));

        it('Should accept an honest dealer', async () => {
            await check(getInput(0), committee, secrets(0));
            await check(getInput(4), committee, secrets(4));
        });

        it('Should reject another member as the dealer', async () => {
            await expect(
                check(getInput(1), committee, secrets(0))
            ).rejects.toThrow();
        });

        it('Should reject a dealer outside of the committee', async () => {
            for (let dealer of [5, MEMBER, -1])
                await expect(
                    check(getInput(dealer), committee, secrets(0))
                ).rejects.toThrow();
            // The key of an unused position is zero
            await expect(
                check(
                    getInput(5),
                    committee,
                    DealingSecrets.random(Scalar.from(0))
                )
            ).rejects.toThrow();
        });

        it('Should reject a different committee', async () => {
            let other = createCommittee(5, 3).committee;
            for (let changed of [
                other,
                new Committee({ ...committee, T: Field(2) }),
                new Committee({ ...committee, N: Field(4) }),
            ])
                await expect(
                    check(getInput(0), changed, secrets(0))
                ).rejects.toThrow();
        });

        it('Should reject an invalid committee', async () => {
            await withCommittee({});
            for (let changes of [
                { T: Field(6) }, // T > N
                { T: Field(0) },
                { T: Field(THRESHOLD + 1) },
                { N: Field(0) },
                { N: Field(4) }, // a key outside of the committee
                { N: Field(6) }, // a member without a key
                { N: Field(MEMBER + 1) },
                { keys: replaceKey(2, zero()) },
                { keys: replaceKey(10, Group.generator) },
            ])
                await expect(withCommittee(changes)).rejects.toThrow();
        });
    });
});
