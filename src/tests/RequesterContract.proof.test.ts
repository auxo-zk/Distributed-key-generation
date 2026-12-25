import {
    AccountUpdate,
    Bool,
    Field,
    Group,
    Mina,
    PrivateKey,
    Scalar,
    UInt32,
    setBackend,
} from 'o1js';
import {
    BatchRecord,
    Committee,
    EncryptionBatchProgram,
    EncryptionProgram,
    KeyTree,
    RequesterContract,
    RequesterPhase,
    ReservationRecord,
    STATE_INDEX,
    SumProgram,
    Tally,
    TotalProgram,
    getRequestVerificationKey,
    initializeRequest,
    proveBatch,
    range,
} from '../index.js';
import { TestCommittee, TestRegistry } from './helpers/committee.js';
import { TestRequest, TestRequestRegistry } from './helpers/request.js';
import { TestRequester, UseCase } from './helpers/requester.js';

/**
 * Collect and publish a total with real proofs. The committee and the request
 * contract only have a prepared state: their own proofs are tested separately
 * due to memory limits.
 */
describe('RequesterContract with proofs', () => {
    let committee: TestCommittee;
    let test: TestRequester;

    /**
     * Create an account by signature, with a prepared state
     */
    const prepare = (
        key: PrivateKey,
        setState: (update: AccountUpdate) => void
    ) =>
        committee.send(async () => {
            AccountUpdate.fundNewAccount(committee.server);
            setState(AccountUpdate.createSigned(key.toPublicKey()));
        }, [key]);

    beforeAll(async () => {
        setBackend('native');
        await EncryptionProgram.compile();
        await EncryptionBatchProgram.compile();
        await SumProgram.compile();
        await TotalProgram.compile();
        await RequesterContract.compile();
        await UseCase.compile();

        let network = await Mina.LocalBlockchain({ proofsEnabled: true });
        Mina.setActiveInstance(network);
        committee = new TestCommittee(new TestRegistry(network));
        network.setGlobalSlot(committee.slot);
        committee.committee = Committee.fromKeys(
            1,
            range(1).map(() => Group.generator.scale(Scalar.random()))
        );

        let secret = Scalar.random();
        let publicKey = Group.generator.scale(secret);
        let keys = new KeyTree([[publicKey, publicKey]]);
        let registry = new TestRequestRegistry(committee);
        // The registry's own proof is not needed
        registry.register = async (key, config) =>
            prepare(key, (update) => {
                update.account.verificationKey.set(getRequestVerificationKey());
                initializeRequest(update, config);
            });
        let request = new TestRequest(registry, [[secret]], keys);
        test = await TestRequester.create(registry, request);

        let { storage } = committee;
        storage.addBatch(
            new BatchRecord({
                session: Field(1),
                committeeHash: committee.committee.hash(),
                dealers: Field(1),
                keyRoot: keys.getRoot(),
            }),
            keys
        );
        storage.addReservation(
            new ReservationRecord({
                customer: request.contract.address,
                firstKey: UInt32.zero,
                count: UInt32.one,
            })
        );
        await prepare(committee.key, (update) => {
            for (let [index, value] of [
                [STATE_INDEX.BATCHES_ROOT, storage.batchesRoot],
                [STATE_INDEX.RESERVATIONS_ROOT, storage.reservationsRoot],
            ] as const)
                AccountUpdate.setValue(
                    update.body.update.appState[index],
                    value
                );
        });
    });

    it('Should collect and publish a total', async () => {
        let { contract, useCase } = test;
        let collection = await test.start(0, 1);
        let entries = [
            await test.encrypt(collection, 0, [3n]),
            await test.encrypt(collection, 0, [4n, 1n]),
        ];
        await test.submit(entries);

        await test.stop();
        let result = await test.prove(collection);
        await test.publish(collection, result);
        expect(contract.phase.get()).toEqual(RequesterPhase.PUBLISHED);
        expect(contract.tally.get()).toEqual(
            Tally.from(0, result.total).hash(test.request.contract.address)
        );

        let [secret] = test.request.shares[0];
        let point = result.total.M[0].points[0].sub(
            result.total.R[0].points[0].scale(secret)
        );
        expect(point.equals(Group.generator.scale(7)).toBoolean()).toEqual(
            true
        );

        // The owner of the use case's key can not call the requester
        let { batch, proof } = await proveBatch(entries);
        await expect(
            committee.send(async () => {
                let parent = AccountUpdate.create(useCase.address);
                parent.requireSignature();
                parent.body.incrementNonce = Bool(false);
                parent.body.useFullCommitment = Bool(true);
                await contract.addEncryptions(batch, proof);
                parent.approve(contract.self);
            }, [test.useCaseKey])
        ).rejects.toThrow('Update_not_permitted_access');
    });
});
