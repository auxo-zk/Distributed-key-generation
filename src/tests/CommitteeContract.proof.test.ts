import {
    Field,
    Mina,
    PrivateKey,
    UInt32,
    UInt64,
    initializeBindings,
    setBackend,
} from 'o1js';
import {
    CommitteeContract,
    CommitteeRegistryContract,
    DealingProgram,
    FoldProgram,
    ReserveMode,
    Settlement,
    SettlementProgram,
    SettlementProof,
    getCommitteeVerificationKey,
} from '../index.js';
import { TestCommittee, createSettings } from './helpers/committee.js';
import { Consumer } from './helpers/consumer.js';

/**
 * Complete batches with real proofs
 */
describe('CommitteeContract with proofs', () => {
    let test: TestCommittee;

    beforeAll(async () => {
        // All programs can need more than the 4 GB available to WebAssembly
        setBackend('native');
        await initializeBindings();
        // Proving time doubles from 2^15 rows
        for (let program of [FoldProgram, SettlementProgram, CommitteeContract])
            for (let { rows } of Object.values(await program.analyzeMethods()))
                expect(rows).toBeLessThan(2 ** 15);
        await DealingProgram.compile();
        await FoldProgram.compile();
        await SettlementProgram.compile();
        let { verificationKey } = await CommitteeContract.compile();
        // Otherwise, run scripts/updateVerificationKeys.ts
        let approved = getCommitteeVerificationKey();
        expect(verificationKey.hash).toEqual(approved.hash);
        expect(verificationKey.data).toEqual(approved.data);
        await CommitteeRegistryContract.compile();
        await Consumer.compile();
        let network = await Mina.LocalBlockchain({ proofsEnabled: true });
        Mina.setActiveInstance(network);
        test = await TestCommittee.create(network);
        await test.setCommittee(3, 2);
    });

    it('Should finalize a batch', async () => {
        await test.open();
        let dealings = [await test.deal(2), await test.deal(0)];
        await test.close();
        let { proof, keys } = await test.settle(await test.fetchActions());

        // Results can not be changed
        let forged = new SettlementProof({
            proof: proof.proof,
            maxProofsVerified: 1,
            publicInput: undefined,
            publicOutput: new Settlement({
                ...proof.publicOutput,
                keyRoot: Field(1),
            }),
        });
        await expect(test.finalize(forged, keys!)).rejects.toThrow();

        await test.finalize(proof, keys!);
        expect(test.checkKeys(dealings, keys!.points)).toEqual(true);
        expect(proof.publicOutput.keyRoot).toEqual(keys!.getRoot());
        expect(test.contract.batchCount.get()).toEqual(UInt32.one);
        expect(test.contract.batchesRoot.get()).toEqual(
            test.storage.batchesRoot
        );
    });

    it('Should abort the next batch without dealings', async () => {
        await test.open();
        await test.close();
        let { proof } = await test.settle(await test.fetchActions());
        await test.abort(proof);
        expect(test.contract.batchCount.get()).toEqual(UInt32.one);
        expect(test.contract.phase.get()).toEqual(Field(0));
    });

    it('Should reserve keys and use them in another contract', async () => {
        let { contract, storage } = test;
        let [, , treasury] = test.network.testAccounts;
        let key = PrivateKey.random();
        let consumer = new Consumer(key.toPublicKey());
        await test.send(async () => {
            await Consumer.create(
                test.registry.contract.address,
                test.server,
                consumer.address
            );
        }, [key]);
        await test.reserve(test.server, 1, [test.owner.key]);

        await test.sendAsOwner(() =>
            contract.setSettings(
                createSettings({
                    reserveMode: ReserveMode.PAID,
                    price: UInt64.from(5),
                    treasury,
                })
            )
        );
        let before = Mina.getBalance(treasury).toBigInt();
        await test.reserve(consumer.address, 2);
        expect(Mina.getBalance(treasury).toBigInt() - before).toEqual(10n);

        await test.send(() =>
            consumer.use(test.getReference(storage.getReservedKey(1)))
        );
        expect(consumer.publicKey.get()).toEqual(
            storage.getReservedKey(1).publicKey
        );
    });
});
