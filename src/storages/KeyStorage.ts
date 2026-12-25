import { Field, Group, MerkleTree, MerkleWitness, Poseidon } from 'o1js';

export { ENTRY_LEVELS, KEY_TREE_HEIGHT, KeyWitness, KeyTree };

/**
 * Tree of a batch's keys: 8 keys x 32 entries. Entry 0 is the public key,
 * entry j + 1 is the public share of member j. Unused leaves are zero.
 */
const ENTRY_LEVELS = 5;

const KEY_TREE_HEIGHT = ENTRY_LEVELS + 3 + 1;

class KeyWitness extends MerkleWitness(KEY_TREE_HEIGHT) {}

class KeyTree {
    private tree = new MerkleTree(KEY_TREE_HEIGHT);

    /**
     * @param entries Public key and members' public shares of each key
     */
    constructor(readonly entries: Group[][]) {
        entries.forEach((points, key) =>
            points.forEach((e, entry) =>
                this.tree.setLeaf(
                    KeyTree.calculateIndex(key, entry),
                    KeyTree.calculateLeaf(e)
                )
            )
        );
    }

    static calculateIndex(key: number, entry: number): bigint {
        return BigInt(key * 2 ** ENTRY_LEVELS + entry);
    }

    static calculateLeaf(point: Group): Field {
        return Poseidon.hash([point.x, point.y]);
    }

    get publicKeys(): Group[] {
        return this.entries.map((e) => e[0]);
    }

    getRoot(): Field {
        return this.tree.getRoot();
    }

    getWitness(key: number, entry: number): KeyWitness {
        return new KeyWitness(
            this.tree.getWitness(KeyTree.calculateIndex(key, entry))
        );
    }
}
