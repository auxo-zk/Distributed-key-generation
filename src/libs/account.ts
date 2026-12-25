import { Field, Mina, Permissions, PublicKey } from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';

export { registryPermissions, fetchSingleActions };

/**
 * Permissions of a registry, which has no owner
 */
const registryPermissions = (): Permissions => ({
    ...Utils.lockedPermissions(),
    editActionState: Permissions.impossible(),
});

/**
 * Fetch the actions of an account that dispatches one at a time, in order
 * @param start Action state to start from
 */
async function fetchSingleActions(
    address: PublicKey,
    start: Field
): Promise<Field[][]> {
    let result = await Mina.fetchActions(address, { fromActionState: start });
    if (!Array.isArray(result)) throw new Error(result.error.statusText);
    return result.map(({ actions }) => {
        if (actions.length !== 1) throw new Error('Unexpected actions!');
        return actions[0].map((e) => Field(e));
    });
}
