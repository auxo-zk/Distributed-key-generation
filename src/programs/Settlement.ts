import {
    Bool,
    Field,
    Group,
    Poseidon,
    Provable,
    Scalar,
    SelfProof,
    Struct,
    Void,
    ZkProgram,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { BATCH_SIZE, INST_LIMITS } from '../constants.js';
import { Dealing } from './Dealing.js';
import { Committee } from '../storages/CommitteeStorage.js';
import {
    ENTRY_LEVELS,
    KEY_TREE_HEIGHT,
    KeyTree,
} from '../storages/KeyStorage.js';

export {
    FOLD_SIZE,
    closingMarker,
    FoldOutput,
    FoldProgram,
    FoldProof,
    Settlement,
    SettlementProgram,
    SettlementProof,
    proveSettlement,
};

const { MEMBER, THRESHOLD } = INST_LIMITS;

const COEFFICIENTS = BATCH_SIZE * THRESHOLD;

/**
 * Number of dealings processed by a proof, 7 or more exceed 2^15 rows
 */
const FOLD_SIZE = 6;

/**
 * Last action of a batch, dispatched after the deadline.
 * The network accepts any of the 5 latest action states as a precondition, so
 * without this marker the latest dealings could be left out of a settlement.
 * Its length differs from a dealing, so they can not be confused.
 */
function closingMarker(session: Field): Field[] {
    return [Field(0xc105ed), session];
}

/**
 * Sums start from a point whose discrete logarithm is unknown. They can not
 * reach zero, which allows cheaper additions.
 */
let offset: Group | undefined;

function getOffset(): Group {
    return (offset ??= Poseidon.hashToGroup([
        ...'dkg-sum-offset'.split('').map((e) => Field(e.charCodeAt(0))),
    ]));
}

const toPoints = (fields: Field[]) =>
    [...Array(fields.length / 2).keys()].map((i) =>
        Group.from(fields[2 * i], fields[2 * i + 1])
    );

const toCoordinates = (points: Group[]) => points.flatMap((e) => [e.x, e.y]);

const select = (condition: Bool, x: Field, y: Field) =>
    y.add(condition.toField().mul(x.sub(y))).seal();

const selectPoint = (condition: Bool, a: Group, b: Group) =>
    Group.from(select(condition, a.x, b.x), select(condition, a.y, b.y));

/**
 * Fields of a dealing. Its points were already checked by the dealing proof.
 */
const RawDealing = Provable.Array(Field, Dealing.sizeInFields());

const RawSums = Provable.Array(Field, 2 * COEFFICIENTS);

type FoldState = { actionState: Field; dealers: Bool[]; sums: Group[] };

/**
 * Process the next action of the queue.
 * Only the first dealing of each member for this session and committee counts,
 * but every action moves the action state.
 */
function processAction(
    session: Field,
    committeeHash: Field,
    state: FoldState,
    action: Field[],
    isUsed: Bool
): FoldState {
    let isDealer = state.dealers.map((_, j) => action[2].equals(j));
    let isMember = isDealer
        .reduce((sum, e) => sum.add(e.toField()), Field(0))
        .seal()
        .equals(1);
    let hasDealt = isDealer
        .reduce(
            (sum, e, j) => sum.add(e.toField().mul(state.dealers[j].toField())),
            Field(0)
        )
        .seal()
        .equals(1);
    let isCounted = isUsed
        .and(isMember)
        .and(hasDealt.not())
        .and(action[0].equals(session))
        .and(action[1].equals(committeeHash));

    let start = 3 + 2 * MEMBER;
    let commitments = toPoints(action.slice(start, start + 2 * COEFFICIENTS));
    return {
        actionState: select(
            isUsed,
            Utils.updateActionState(state.actionState, [action]),
            state.actionState
        ),
        dealers: state.dealers.map((e, j) => e.or(isDealer[j].and(isCounted))),
        sums: state.sums.map((sum, k) => {
            // Zero points are skipped: no other point has x = 0
            let isAdded = isCounted.and(commitments[k].x.equals(0).not());
            let operand = selectPoint(isAdded, commitments[k], getOffset());
            return selectPoint(isAdded, sum.addNonZero(operand), sum);
        }),
    };
}

const initialState = (actionState: Field): FoldState => ({
    actionState,
    dealers: [...Array(MEMBER)].map(() => Bool(false)),
    sums: [...Array(COEFFICIENTS)].map(() => getOffset()),
});

class FoldOutput extends Struct({
    session: Field,
    committeeHash: Field,
    // Action states before and after the processed actions
    start: Field,
    end: Field,
    // Bit j is set if member j has dealt
    dealers: Field,
    // Hash of the sums of commitments
    sums: Field,
}) {}

const toOutput = (
    batch: { session: Field; committeeHash: Field; start: Field },
    state: FoldState
) => ({
    publicOutput: new FoldOutput({
        session: batch.session,
        committeeHash: batch.committeeHash,
        start: batch.start,
        end: state.actionState,
        dealers: Field.fromBits(state.dealers),
        sums: Poseidon.hash(toCoordinates(state.sums)),
    }),
});

/**
 * Sum up the dealings of a batch.
 * Unused slots do not move the action state, so they can not hide an action.
 */
const FoldProgram = ZkProgram({
    name: 'dkg-fold',
    publicOutput: FoldOutput,
    methods: {
        first: {
            privateInputs: [
                Field,
                Field,
                Field,
                Provable.Array(RawDealing, FOLD_SIZE),
                Provable.Array(Bool, FOLD_SIZE),
            ],
            async method(
                session: Field,
                committeeHash: Field,
                start: Field,
                actions: Field[][],
                isUsed: Bool[]
            ) {
                let state = initialState(start);
                actions.forEach((e, i) => {
                    state = processAction(
                        session,
                        committeeHash,
                        state,
                        e,
                        isUsed[i]
                    );
                });
                return toOutput({ session, committeeHash, start }, state);
            },
        },
        next: {
            privateInputs: [
                SelfProof<Void, FoldOutput>,
                RawSums,
                Provable.Array(RawDealing, FOLD_SIZE),
                Provable.Array(Bool, FOLD_SIZE),
            ],
            async method(
                earlierProof: SelfProof<Void, FoldOutput>,
                sums: Field[],
                actions: Field[][],
                isUsed: Bool[]
            ) {
                earlierProof.verify();
                let batch = earlierProof.publicOutput;
                Poseidon.hash(sums).assertEquals(batch.sums);
                let state: FoldState = {
                    actionState: batch.end,
                    dealers: batch.dealers.toBits(MEMBER),
                    sums: toPoints(sums),
                };
                actions.forEach((e, i) => {
                    state = processAction(
                        batch.session,
                        batch.committeeHash,
                        state,
                        e,
                        isUsed[i]
                    );
                });
                return toOutput(batch, state);
            },
        },
    },
});

class FoldProof extends ZkProgram.Proof(FoldProgram) {}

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

/**
 * Multiply by a small constant
 */
function multiply(point: Group, factor: number): Group {
    let result = point;
    for (let bit of factor.toString(2).slice(1)) {
        result = result.addNonZero(result);
        if (bit === '1') result = result.addNonZero(point);
    }
    return result;
}

/**
 * Derive the public key and the public share of all members
 * @param sums Sums of the commitments to a key's coefficients, plus the offset
 */
function deriveKey(sums: Group[]): Group[] {
    let removeOffset = (point: Group, x: number) => {
        let factor = sums.reduce(
            (sum, _, k) => sum + BigInt(x) ** BigInt(k),
            0n
        );
        return point.addNonZero(
            getOffset().scale(Scalar.from(factor)).neg(),
            true
        );
    };
    let points = [removeOffset(sums[0], 0)];
    for (let x = 1; x <= MEMBER; x++) {
        let point = sums[sums.length - 1];
        for (let k = sums.length - 2; k >= 0; k--)
            point = multiply(point, x).addNonZero(sums[k]);
        points.push(removeOffset(point, x));
    }
    return points;
}

const deriveKeys = (sums: Group[]) =>
    [...Array(BATCH_SIZE).keys()].map((i) =>
        deriveKey(sums.slice(i * THRESHOLD, (i + 1) * THRESHOLD))
    );

class Settlement extends Struct({
    session: Field,
    committeeHash: Field,
    start: Field,
    end: Field,
    dealers: Field,
    // Root of the key tree, zero if the batch failed
    keyRoot: Field,
    // Whether at least T members have dealt
    isSuccessful: Bool,
}) {}

const countDealers = (dealers: Field) =>
    dealers
        .toBits(MEMBER)
        .reduce((sum, e) => sum.add(e.toField()), Field(0))
        .seal();

const SettlementProgram = ZkProgram({
    name: 'dkg-settlement',
    publicOutput: Settlement,
    methods: {
        finalize: {
            privateInputs: [FoldProof, RawSums, Committee],
            async method(
                proof: FoldProof,
                sums: Field[],
                committee: Committee
            ) {
                proof.verify();
                let { sums: sumsHash, ...batch } = proof.publicOutput;
                Poseidon.hash(sums).assertEquals(sumsHash);
                committee.hash().assertEquals(batch.committeeHash);
                let { members } = committee.assertValid();
                countDealers(batch.dealers).assertGreaterThanOrEqual(
                    committee.T,
                    'Not enough dealers'
                );

                let empty = Field(0);
                let roots = deriveKeys(toPoints(sums)).map((points) => {
                    let leaves = points.map((e, i) => {
                        let leaf = KeyTree.calculateLeaf(e);
                        return i === 0 ? leaf : leaf.mul(members[i - 1]).seal();
                    });
                    let subtree = calculateRoot(leaves, ENTRY_LEVELS);
                    empty = subtree.empty;
                    return subtree.root;
                });
                let { root } = calculateRoot(
                    roots,
                    KEY_TREE_HEIGHT - 1 - ENTRY_LEVELS,
                    empty
                );
                return {
                    publicOutput: new Settlement({
                        ...batch,
                        keyRoot: root,
                        isSuccessful: Bool(true),
                    }),
                };
            },
        },
        abort: {
            privateInputs: [FoldProof, Committee],
            async method(proof: FoldProof, committee: Committee) {
                proof.verify();
                let { sums: _, ...batch } = proof.publicOutput;
                committee.hash().assertEquals(batch.committeeHash);
                countDealers(batch.dealers).assertLessThan(
                    committee.T,
                    'Enough dealers'
                );
                return {
                    publicOutput: new Settlement({
                        ...batch,
                        keyRoot: Field(0),
                        isSuccessful: Bool(false),
                    }),
                };
            },
        },
    },
});

class SettlementProof extends ZkProgram.Proof(SettlementProgram) {}

/**
 * Prove the result of a batch. Anyone can do it with public data.
 * @param batch Session ID, committee and action state before the first action
 * @param actions All actions of the batch in order, without the closing marker
 * @returns Proof, and the generated keys if enough members have dealt
 */
async function proveSettlement(
    batch: { session: Field; committee: Committee; start: Field },
    actions: Field[][]
): Promise<{ proof: SettlementProof; keys?: KeyTree }> {
    let { session, start } = batch;
    let committeeHash = batch.committee.hash();
    let state = initialState(start);
    let proof: FoldProof | undefined;
    for (let i = 0; i === 0 || i < actions.length; i += FOLD_SIZE) {
        let sums = toCoordinates(state.sums);
        let chunk = actions.slice(i, i + FOLD_SIZE);
        let isUsed = [...Array(FOLD_SIZE).keys()].map((e) =>
            Bool(e < chunk.length)
        );
        chunk.forEach((e) => {
            state = processAction(session, committeeHash, state, e, Bool(true));
        });
        while (chunk.length < FOLD_SIZE)
            chunk.push(Array(Dealing.sizeInFields()).fill(Field(0)));
        let result = proof
            ? await FoldProgram.next(proof, sums, chunk, isUsed)
            : await FoldProgram.first(
                  session,
                  committeeHash,
                  start,
                  chunk,
                  isUsed
              );
        proof = result.proof as FoldProof;
    }

    let numDealers = state.dealers.filter((e) => e.toBoolean()).length;
    if (numDealers < Number(batch.committee.T)) {
        let result = await SettlementProgram.abort(proof!, batch.committee);
        return { proof: result.proof as SettlementProof };
    }
    let result = await SettlementProgram.finalize(
        proof!,
        toCoordinates(state.sums),
        batch.committee
    );
    let keys = new KeyTree(
        deriveKeys(state.sums).map((e) =>
            e.slice(0, Number(batch.committee.N) + 1)
        )
    );
    return { proof: result.proof as SettlementProof, keys };
}
