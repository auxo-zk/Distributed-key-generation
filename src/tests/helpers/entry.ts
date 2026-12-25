import { Field, Group, Scalar } from 'o1js';
import { Entry, GROUP_SIZE, range } from '../../index.js';

export { createEntry };

/**
 * Encrypt a group of values without a proof. Missing values are zero.
 */
function createEntry(
    publicKey: Group,
    group: number,
    values: number[],
    context = Field(0)
): Entry {
    let randoms = range(GROUP_SIZE).map(() => Scalar.random());
    return new Entry({
        context,
        group: Field(group),
        R: randoms.map((e) => Group.generator.scale(e)),
        M: randoms.map((e, i) =>
            Group.generator.scale(values[i] ?? 0).add(publicKey.scale(e))
        ),
    });
}
