import {
    AccountUpdate,
    DeployArgs,
    Field,
    Group,
    PrivateKey,
    PublicKey,
    Scalar,
    SmartContract,
    State,
    UInt32,
    method,
    state,
} from 'o1js';
import { ECElGamal } from '@auxo-dev/auxo-libs';
import {
    ChunkPoints,
    CombinationRunner,
    CommitteeRoots,
    Decryption,
    DecryptionProof,
    DecryptionResult,
    EncryptedTotal,
    KeyTree,
    PackedValues,
    RegistryStorage,
    RequestContract,
    RequestContractConfig,
    RequestContractRecord,
    RequestRecord,
    RequestRegistryContract,
    RequestStorage,
    ReservedKey,
    ResponseInput,
    ResponseProgram,
    ResponseProof,
    Committee,
    Tally,
    computeResponse,
    fetchResponses,
    getRequestVerificationKey,
    proveDecryption,
} from '../../index.js';
import { TestCommittee, WINDOW, range } from './committee.js';

export { Requester, TestRequest, TestRequestRegistry, encryptTotal, search };

/**
 * A minimal requester, that provides any tally
 */
class Requester extends SmartContract {
    @state(PublicKey) requestContract = State<PublicKey>();
    @state(Field) tally = State<Field>();
    // Hash of a result
    @state(Field) result = State<Field>();

    static SLOT = 2;

    async deploy(args?: DeployArgs & { requestContract: PublicKey }) {
        await super.deploy(args);
        if (args) this.requestContract.set(args.requestContract);
    }

    @method async publish(tally: Field) {
        this.tally.set(tally);
    }

    @method async read(tally: Tally, result: DecryptionResult) {
        let account = this.requestContract.getAndRequireEquals();
        this.tally.requireEquals(tally.hash(account));
        this.result.set(result.verify(account, tally).hash());
    }
}

/**
 * Encrypt vectors and add them up. Missing entries are not encrypted.
 */
function encryptTotal(
    publicKey: Group,
    length: number,
    vectors: { [index: number]: bigint }[]
): EncryptedTotal {
    let R = range(length).map(() => Group.zero);
    let M = range(length).map(() => Group.zero);
    for (let vector of vectors)
        for (let [index, value] of Object.entries(vector)) {
            let i = Number(index);
            let random = Scalar.random();
            R[i] = R[i].add(Group.generator.scale(random));
            M[i] = M[i]
                .add(Group.generator.scale(Scalar.from(value)))
                .add(publicKey.scale(random));
        }
    return new EncryptedTotal(R, M);
}

/**
 * Settings for finding decrypted values
 */
const search = { max: 1_000_000n, table: ECElGamal.Lib.createBabySteps(1000) };

class TestRequestRegistry {
    contract = new RequestRegistryContract(this.key.toPublicKey());
    storage = new RegistryStorage(RequestContractRecord.calculateLeaf);

    constructor(
        readonly committee: TestCommittee,
        readonly key = PrivateKey.random()
    ) {}

    static async create(committee: TestCommittee) {
        let test = new TestRequestRegistry(committee);
        await test.deploy();
        return test;
    }

    async deploy() {
        let { registry, server } = this.committee;
        await this.committee.send(async () => {
            AccountUpdate.fundNewAccount(server);
            await this.contract.deploy({
                committeeRegistry: registry.contract.address,
            });
        }, [this.key]);
    }

    getConfig(
        requester: PublicKey,
        changes: Partial<{
            requester: PublicKey;
            slot: Field;
            committee: PublicKey;
            window: UInt32;
        }> = {}
    ) {
        return new RequestContractConfig({
            requester,
            slot: Field(Requester.SLOT),
            committee: this.committee.contract.address,
            window: UInt32.from(WINDOW),
            ...changes,
        });
    }

    async register(
        key: PrivateKey,
        config: RequestContractConfig,
        options: {
            verificationKey?: ReturnType<typeof getRequestVerificationKey>;
            committees?: RegistryStorage;
            storage?: RegistryStorage;
            signers?: PrivateKey[];
        } = {}
    ) {
        let address = key.toPublicKey();
        let { registry, server } = this.committee;
        let committees = options.committees ?? registry.storage;
        await this.committee.send(async () => {
            AccountUpdate.fundNewAccount(server);
            await this.contract.create(
                address,
                config,
                options.verificationKey ?? getRequestVerificationKey(),
                committees.root,
                committees.getAccountWitness(config.committee),
                (options.storage ?? this.storage).getNextWitness()
            );
        }, options.signers ?? [key]);
        this.storage.append(address);
    }
}

/**
 * A request contract and its requester, on a local network
 */
class TestRequest {
    requesterKey = PrivateKey.random();
    contract = new RequestContract(this.key.toPublicKey());
    requester = new Requester(this.requesterKey.toPublicKey());
    storage = new RequestStorage();

    constructor(
        readonly registry: TestRequestRegistry,
        // Shares of all members: [member][key]
        readonly shares: Scalar[][],
        readonly keys: KeyTree,
        readonly key = PrivateKey.random()
    ) {}

    static async create(
        registry: TestRequestRegistry,
        shares: Scalar[][],
        keys: KeyTree
    ) {
        let test = new TestRequest(registry, shares, keys);
        let { committee } = registry;
        await committee.send(async () => {
            AccountUpdate.fundNewAccount(committee.server);
            await test.requester.deploy({
                requestContract: test.contract.address,
            });
        }, [test.requesterKey]);
        await registry.register(
            test.key,
            registry.getConfig(test.requester.address)
        );
        return test;
    }

    get committee() {
        return this.registry.committee;
    }

    async publish(tally: Tally, account = this.contract.address) {
        await this.committee.send(() =>
            this.requester.publish(tally.hash(account))
        );
    }

    get nextDeadline() {
        return UInt32.from(this.committee.slot + WINDOW + 5);
    }

    async open(
        tally: Tally,
        changes: {
            key?: ReservedKey;
            committee?: Committee;
            deadline?: UInt32;
        } = {}
    ) {
        let { storage, committee } = this.committee;
        await this.committee.send(() =>
            this.contract.open(
                tally,
                new CommitteeRoots({
                    batchesRoot: storage.batchesRoot,
                    reservationsRoot: storage.reservationsRoot,
                }),
                changes.key ?? storage.getReservedKey(Number(tally.key)),
                changes.committee ?? committee,
                this.storage.getWitness(tally.key),
                changes.deadline ?? this.nextDeadline
            )
        );
    }

    /**
     * Response of a member, that does not depend on the local network
     */
    async createResponse(
        member: number,
        chunk: number,
        total: EncryptedTotal,
        changes: {
            share?: Scalar;
            entry?: number;
            points?: Group[];
            input?: Partial<ResponseInput>;
        } = {}
    ): Promise<[ChunkPoints, ResponseProof]> {
        // Tests only use the first batch
        let tally = this.contract.tally.get();
        let key = Number(tally.key);
        let share = changes.share ?? this.shares[member][key];
        let points = changes.points
            ? new ChunkPoints({ points: changes.points })
            : total.R[chunk];
        let { proof } = await ResponseProgram.respond(
            new ResponseInput({
                tally: tally.hash(this.contract.address),
                encryptedR: tally.encryptedR,
                keyRoot: this.contract.keyRoot.get(),
                keyEntry: this.contract.keyEntry.get(),
                member: Field(member),
                chunk: Field(chunk),
                ...changes.input,
            }),
            share,
            this.keys.getKeyWitness(key, changes.entry ?? member + 1),
            points,
            total.hashesOfR
        );
        return [
            new ChunkPoints({ points: computeResponse(points, share) }),
            proof as ResponseProof,
        ];
    }

    /**
     * The server relays responses
     */
    async submit(points: ChunkPoints, proof: ResponseProof) {
        this.committee.wait(1);
        await this.committee.send(() => this.contract.respond(points, proof));
    }

    async respond(...args: Parameters<TestRequest['createResponse']>) {
        await this.submit(...(await this.createResponse(...args)));
    }

    async prove(total: EncryptedTotal, run?: CombinationRunner) {
        return proveDecryption(
            {
                request: this.contract.count.get(),
                threshold: Number(this.committee.committee.T),
            },
            total,
            await fetchResponses(this.contract.address),
            search,
            run
        );
    }

    async finalize(proof: DecryptionProof, values: PackedValues) {
        let { key } = this.contract.tally.get();
        await this.committee.send(() =>
            this.contract.finalize(proof, values, this.storage.getWitness(key))
        );
        let { record } = (await this.getEvent('finalized')) as {
            record: RequestRecord;
        };
        this.storage.set(key, new RequestRecord(record));
    }

    async expire() {
        let { key } = this.contract.tally.get();
        await this.committee.send(() =>
            this.contract.expire(this.storage.getWitness(key))
        );
        let record = (await this.getEvent('expired')) as RequestRecord;
        this.storage.set(key, new RequestRecord(record));
    }

    async getEvent(type: string): Promise<unknown> {
        let [latest] = await this.contract.fetchEvents();
        if (latest.type !== type) throw new Error('Unexpected event!');
        return latest.event.data;
    }

    /**
     * A correct statement for the current request, without a valid proof
     */
    async createStatement(
        total: EncryptedTotal,
        values: PackedValues,
        changes: Partial<Decryption> = {}
    ): Promise<DecryptionProof> {
        let output = new Decryption({
            request: this.contract.count.get(),
            threshold: this.committee.committee.T,
            chunks: Field(total.chunks),
            actionState: this.contract.account.actionState.get(),
            responses: total.hashesOfR,
            encrypted: total.hashesOfM,
            values: DecryptionResult.hashValues(values, total.chunks),
            ...changes,
        });
        return DecryptionProof.dummy(
            undefined,
            output,
            2
        ) as Promise<DecryptionProof>;
    }
}
