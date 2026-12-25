import { Field, Group, MerkleWitness, Poseidon } from 'o1js';
import { MerkleStorage } from '@auxo-dev/auxo-libs';

export { ENTRY_LEVELS, KEY_TREE_HEIGHT, KeyWitness, KeyTree };

/**
 * Tree of a batch's keys: 8 keys x 32 entries. Entry 0 is the public key,
 * entry j + 1 is the public share of member j. Unused leaves are zero.
 */
const ENTRY_LEVELS = 5;

const KEY_TREE_HEIGHT = ENTRY_LEVELS + 3 + 1;

class KeyWitness extends MerkleWitness(KEY_TREE_HEIGHT) {}

class KeyTree extends MerkleStorage<Group, [typeof KeyWitness]> {
    /**
     * @param points Public key and members' public shares of each key
     */
    constructor(readonly points: Group[][]) {
        super(KeyWitness);
        this.setMany(
            points.flatMap((e, key) =>
                e.map((point, entry): [bigint, Group] => [
                    KeyTree.calculateIndex(key, entry),
                    point,
                ])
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
        return this.points.map((e) => e[0]);
    }

    calculateLeaf(point: Group): Field {
        return KeyTree.calculateLeaf(point);
    }

    getKeyWitness(key: number, entry: number): KeyWitness {
        return this.getWitness(KeyTree.calculateIndex(key, entry));
    }
}
