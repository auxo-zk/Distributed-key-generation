import {
    AccountUpdate,
    Bool,
    Field,
    Mina,
    Permissions,
    Provable,
    PublicKey,
} from 'o1js';

export {
    requireState,
    lockedPermissions,
    registryPermissions,
    initializeAccount,
    fetchSingleActions,
    requireStateAt,
};

/**
 * Require values in the state of another account from a contract's method,
 * without an additional proof
 */
function requireState(address: PublicKey, values: { [index: number]: Field }) {
    let { state } = AccountUpdate.create(address).body.preconditions.account;
    Object.entries(values).forEach(([index, value]) => {
        state[Number(index)] = { isSome: Bool(true), value };
    });
}

/**
 * State only changes by proofs, and permissions can never change
 */
const lockedPermissions = (): Permissions => ({
    ...Permissions.allImpossible(),
    editState: Permissions.proof(),
    editActionState: Permissions.proof(),
    // Required for being read and called by other contracts
    access: Permissions.none(),
    receive: Permissions.none(),
});

/**
 * Permissions of a registry, which has no owner
 */
const registryPermissions = (): Permissions => ({
    ...lockedPermissions(),
    editActionState: Permissions.impossible(),
});

/**
 * Set the state and locked permissions of a new account
 * @param values First fields of the state, the others are zero
 */
function initializeAccount(update: AccountUpdate, values: Field[]) {
    update.body.update.appState.forEach((e, i) =>
        AccountUpdate.setValue(e, values[i] ?? Field(0))
    );
    update.account.permissions.set(lockedPermissions());
}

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

/**
 * Number of fields in the state of an account
 */
const STATE_SIZE = 32;

/**
 * Require a value in the state of another account, at a variable position
 */
function requireStateAt(address: PublicKey, position: Field, value: Field) {
    let { state } = AccountUpdate.create(address).body.preconditions.account;
    let count = Field(0);
    for (let i = 0; i < STATE_SIZE; i++) {
        let isSome = position.equals(i);
        count = count.add(isSome.toField());
        state[i] = { isSome, value: Provable.if(isSome, value, Field(0)) };
    }
    count.assertEquals(1, 'Invalid state position');
}
