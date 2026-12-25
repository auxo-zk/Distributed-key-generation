import { Field, Poseidon } from 'o1js';

export { calculateRoot };

/**
 * Root of a subtree with 2^levels leaves, where missing leaves are zero
 */
function calculateRoot(leaves: Field[], levels: number, empty = Field(0)) {
    let nodes = leaves;
    for (let i = 0; i < levels; i++) {
        let parents: Field[] = [];
        for (let j = 0; j < nodes.length; j += 2)
            parents.push(Poseidon.hash([nodes[j], nodes[j + 1] ?? empty]));
        nodes = parents;
        empty = Poseidon.hash([empty, empty]);
    }
    return { root: nodes[0], empty };
}
