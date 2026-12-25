import { MerkleTree } from 'o1js';

export { RECORD_TREE_HEIGHT, EmptyRecordTree };

/**
 * Records are append-only, up to 2^20 for each account
 */
const RECORD_TREE_HEIGHT = 21;

const EmptyRecordTree = () => new MerkleTree(RECORD_TREE_HEIGHT);
