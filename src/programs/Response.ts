import {
    AccountUpdate,
    Field,
    Group,
    Provable,
    Scalar,
    Struct,
    ZkProgram,
} from 'o1js';
import { ECElGamal } from '@auxo-dev/auxo-libs';
import { INST_LIMITS } from '../constants.js';
import {
    CHUNK_SIZE,
    ChunkHashes,
    ChunkPoints,
    hashPoints,
} from '../libs/vector.js';
import { KeyTree, KeyWitness } from '../storages/KeyStorage.js';

export {
    Response,
    computeResponse,
    ResponseInput,
    ResponseProgram,
    ResponseProof,
};

const { scale } = ECElGamal.Lib;

const { MEMBER } = INST_LIMITS;

/**
 * Partial decryptions of a chunk by a member, dispatched as an action
 */
class Response extends Struct({
    request: Field,
    // Position of the member in the committee
    member: Field,
    chunk: Field,
    points: Provable.Array(Group, CHUNK_SIZE),
}) {
    /**
     * Hash of an account update's actions that only include this response
     */
    hash(): Field {
        return AccountUpdate.Actions.hash([Response.toFields(this)]);
    }
}

/**
 * Multiply all points by the share of a member
 */
function computeResponse(points: ChunkPoints, share: Scalar): Group[] {
    return points.points.map((e) => scale(e, share));
}

class ResponseInput extends Struct({
    // Hash of the tally for a request contract, which binds the proof to it
    tally: Field,
    // Hash of all chunks of R
    encryptedR: Field,
    // Key tree of a batch, and the entry of the public key
    keyRoot: Field,
    keyEntry: Field,
    member: Field,
    chunk: Field,
}) {}

/**
 * Prove a member's partial decryptions of a chunk. This is the only program
 * that members need to compile.
 */
const ResponseProgram = ZkProgram({
    name: 'dkg-response',
    publicInput: ResponseInput,
    // Hash of the points of the response
    publicOutput: Field,
    methods: {
        respond: {
            privateInputs: [Scalar, KeyWitness, ChunkPoints, ChunkHashes],
            /**
             * @param share The member's share of the key
             * @param witness Public share of the member
             * @param points Points R of the chunk
             * @param hashes Hashes of all chunks of R
             */
            async method(
                input: ResponseInput,
                share: Scalar,
                witness: KeyWitness,
                points: ChunkPoints,
                hashes: ChunkHashes
            ) {
                hashes
                    .hash()
                    .assertEquals(input.encryptedR, 'Incorrect chunks');
                points
                    .hash()
                    .assertEquals(hashes.get(input.chunk), 'Incorrect points');
                // The public key itself is not a share. Unused entries are
                // zero, so only members have a public share
                input.member.assertLessThan(Field(MEMBER), 'Incorrect member');
                witness
                    .calculateIndex()
                    .assertEquals(
                        input.keyEntry.add(input.member).add(1),
                        'Incorrect member'
                    );
                witness
                    .calculateRoot(
                        KeyTree.calculateLeaf(Group.generator.scale(share))
                    )
                    .assertEquals(input.keyRoot, 'Incorrect share');
                return {
                    publicOutput: hashPoints(computeResponse(points, share)),
                };
            },
        },
    },
});

class ResponseProof extends ZkProgram.Proof(ResponseProgram) {}
