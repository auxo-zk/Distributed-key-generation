import {
    Field,
    Group,
    Mina,
    PrivateKey,
    PublicKey,
    Scalar,
    State,
    UInt32,
    fetchCurrentSlot,
} from 'o1js';
import { CommitteeContract, Phase } from '../contracts/Committee.js';
import { CommitteeRegistryContract } from '../contracts/CommitteeRegistry.js';
import {
    REQUEST_LIMITS,
    RequestContract,
    RequestPhase,
} from '../contracts/Request.js';
import {
    RequestContractRecord,
    RequestRegistryContract,
} from '../contracts/RequestRegistry.js';
import { ChunkHashes, ChunkPoints } from '../libs/vector.js';
import {
    DealingInput,
    DealingProgram,
    DealingProof,
    DealingSecrets,
    calculateSessionId,
    computeDealing,
    decryptShares,
} from '../programs/Dealing.js';
import {
    ResponseInput,
    ResponseProgram,
    ResponseProof,
    computeResponse,
} from '../programs/Response.js';
import { Committee } from '../storages/CommitteeStorage.js';
import { ENTRY_LEVELS, KeyTree } from '../storages/KeyStorage.js';
import {
    CommitteeRecord,
    CommitteeWitness,
} from '../storages/RegistryStorage.js';
import {
    BatchTask,
    DealingSubmission,
    RequestTask,
    ResponseSubmission,
} from './MemberData.js';

export { CONFIRMATION_DELAY, MemberError, MemberErrorCode, Member };

/**
 * Slots to wait after a request was opened, 30 minutes. If the network
 * replaces the blocks that opened it, the new ones can have another total with
 * the same key. Partial decryptions of both would reveal their difference.
 */
const CONFIRMATION_DELAY = 20;

type MemberErrorCode =
    // The account can not be read from the network
    | 'NETWORK'
    // Not created by the trusted registry, or its witness is outdated
    | 'NOT_REGISTERED'
    // The key does not belong to a member of the committee
    | 'NOT_MEMBER'
    // Nothing to do now
    | 'NOT_OPEN'
    // The request is too recent, see CONFIRMATION_DELAY
    | 'TOO_EARLY'
    // Data of the server does not match the network
    | 'INCORRECT_DATA'
    // Dealings of the server do not give the member's share. Do not retry
    // automatically: every attempt could reveal one bit about the shares
    | 'INCORRECT_SHARE';

class MemberError extends Error {
    constructor(readonly code: MemberErrorCode, message: string) {
        super(message);
        this.name = 'MemberError';
    }
}

function requireThat(
    condition: boolean,
    code: MemberErrorCode,
    message: string
): asserts condition {
    if (!condition) throw new MemberError(code, message);
}

const isEqual = (a: Field, b: Field) => a.equals(b).toBoolean();

/**
 * Update the account of a contract, whose other states can be read afterwards
 */
async function refresh(state: State<Field>) {
    let value = await readNetwork(() => state.fetch());
    requireThat(value !== undefined, 'NETWORK', 'The account does not exist');
}

async function fetchSlot(): Promise<bigint> {
    // Only a local network can set its slot
    let isLocal = 'setGlobalSlot' in Mina.activeInstance;
    let slot = await readNetwork(async () =>
        isLocal
            ? Mina.getNetworkState().globalSlotSinceGenesis
            : fetchCurrentSlot()
    );
    return BigInt(slot.toString());
}

async function readNetwork<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (error) {
        throw new MemberError('NETWORK', `Can not read the network: ${error}`);
    }
}

/**
 * Actions of a committee member. Everything that comes from a server is
 * checked with the state of the network, so the network must be read from a
 * node that the member trusts, not from that server.
 * Compile DealingProgram before `deal`, and ResponseProgram before `respond`.
 */
class Member {
    readonly publicKey: Group;

    /**
     * @param key The only secret to keep: shares are derived from it and
     * public data. It must be created for this purpose, never use the key of
     * a wallet
     * @param registries Trusted addresses, which must not come from a server
     */
    constructor(
        private readonly key: PrivateKey,
        private readonly registries: {
            committees: PublicKey;
            requests: PublicKey;
        }
    ) {
        this.publicKey = key.toPublicKey().toGroup();
    }

    /**
     * Contribute to the keys of an open batch. It uses new secrets every time,
     * and only the first dealing of a member counts.
     */
    async deal({
        address,
        committee,
        witness,
    }: BatchTask): Promise<DealingSubmission> {
        let registry = new CommitteeRegistryContract(
            this.registries.committees
        );
        await refresh(registry.root);
        this.requireRegistered(
            registry.root.get(),
            CommitteeRecord.calculateLeaf(address),
            witness
        );

        let contract = new CommitteeContract(address);
        await refresh(contract.committeeHash);
        let committeeHash = contract.committeeHash.get();
        requireThat(
            isEqual(committee.hash(), committeeHash),
            'INCORRECT_DATA',
            'Incorrect committee'
        );
        let dealer = this.findPosition(committee);
        requireThat(
            isEqual(contract.phase.get(), Phase.OPEN) &&
                (await fetchSlot()) <= contract.deadline.get().toBigint(),
            'NOT_OPEN',
            'The batch does not accept dealings'
        );

        let input = new DealingInput({
            session: calculateSessionId(address, contract.session.get()),
            committeeHash,
            dealer: Field(dealer),
        });
        let secrets = DealingSecrets.random(this.key.s);
        let { proof } = await DealingProgram.deal(input, committee, secrets);
        return new DealingSubmission(
            address,
            computeDealing(input, committee, secrets),
            proof as DealingProof
        );
    }

    /**
     * Decrypt one chunk of an open request partially. Every chunk of the total
     * needs a response.
     */
    async respond(
        task: RequestTask,
        chunk: number
    ): Promise<ResponseSubmission> {
        let { address, points } = task;
        // Without this check, a server could prepare an account that asks to
        // decrypt the vector of a single user
        let registry = new RequestRegistryContract(this.registries.requests);
        await refresh(registry.root);
        this.requireRegistered(
            registry.root.get(),
            RequestContractRecord.calculateLeaf(address),
            task.witness
        );

        let contract = new RequestContract(address);
        await refresh(contract.phase);
        let slot = await fetchSlot();
        requireThat(
            isEqual(contract.phase.get(), RequestPhase.OPEN) &&
                slot <= contract.deadline.get().toBigint(),
            'NOT_OPEN',
            'The request does not accept responses'
        );
        // The last slot when it could be opened
        let opened = contract.expiry
            .get()
            .sub(UInt32.from(REQUEST_LIMITS.EXPIRY))
            .toBigint();
        requireThat(
            slot >= opened + BigInt(CONFIRMATION_DELAY),
            'TOO_EARLY',
            'The request is not confirmed yet'
        );

        let tally = contract.tally.get();
        let hashes = ChunkHashes.from(points.map((e) => e.hash()));
        requireThat(
            isEqual(hashes.hash(), tally.encryptedR) &&
                isEqual(tally.chunks, Field(points.length)),
            'INCORRECT_DATA',
            'Incorrect points'
        );
        if (!Number.isInteger(chunk) || chunk < 0 || chunk >= points.length)
            throw new Error('Incorrect chunk!');

        let member = this.findPosition(task.committee);
        let keyRoot = contract.keyRoot.get();
        let keyEntry = contract.keyEntry.get();
        let share = this.calculateShare(task, member, keyRoot, keyEntry);
        let { proof } = await ResponseProgram.respond(
            new ResponseInput({
                tally: tally.hash(address),
                encryptedR: tally.encryptedR,
                keyRoot,
                keyEntry,
                member: Field(member),
                chunk: Field(chunk),
            }),
            share,
            task.keyWitness,
            points[chunk],
            hashes
        );
        return new ResponseSubmission(
            address,
            new ChunkPoints({ points: computeResponse(points[chunk], share) }),
            proof as ResponseProof
        );
    }

    private requireRegistered(
        root: Field,
        leaf: Field,
        witness: CommitteeWitness
    ) {
        requireThat(
            isEqual(witness.calculateRoot(leaf), root),
            'NOT_REGISTERED',
            'The contract is not registered'
        );
    }

    private findPosition(committee: Committee): number {
        let position = committee.keys.findIndex((e) =>
            e.equals(this.publicKey).toBoolean()
        );
        requireThat(
            position >= 0,
            'NOT_MEMBER',
            'Not a member of the committee'
        );
        return position;
    }

    /**
     * The member's share of a key, which is checked with its public share
     */
    private calculateShare(
        { dealings, keyWitness }: RequestTask,
        member: number,
        keyRoot: Field,
        keyEntry: Field
    ): Scalar {
        requireThat(
            isEqual(keyWitness.calculateIndex(), keyEntry.add(member + 1)),
            'INCORRECT_DATA',
            'Incorrect witness of the public share'
        );
        let key = Number(keyEntry) / 2 ** ENTRY_LEVELS;
        let sum: bigint;
        try {
            sum = dealings.reduce(
                (sum, e) =>
                    sum + decryptShares(e, member, this.key.s)[key].toBigInt(),
                0n
            );
        } catch {
            throw new MemberError('INCORRECT_SHARE', 'Incorrect dealings');
        }
        let share = Scalar.from(sum);
        requireThat(
            share.toBigInt() !== 0n &&
                isEqual(
                    keyWitness.calculateRoot(
                        KeyTree.calculateLeaf(Group.generator.scale(share))
                    ),
                    keyRoot
                ),
            'INCORRECT_SHARE',
            'Incorrect dealings'
        );
        return share;
    }
}
