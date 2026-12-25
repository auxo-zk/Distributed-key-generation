import fs from 'fs';
import { Mina, PrivateKey } from 'o1js';

export { ChainRecorder };

type LocalBlockchain = Awaited<ReturnType<typeof Mina.LocalBlockchain>>;

type RecordedTransaction = { slot: number; transaction: string };

/**
 * A local network that continues in another process. Transactions are saved
 * with their proofs and signatures, and verified again on a new network.
 */
class ChainRecorder {
    private constructor(
        readonly network: LocalBlockchain,
        private readonly file: string,
        // Slot of the latest transaction
        public slot: number
    ) {}

    /**
     * @param files Transactions of earlier processes, in order
     * @param file Transactions of this process
     * @param accounts Accounts that exist and have funds at the start
     */
    static async start(
        files: string[],
        file: string,
        accounts: PrivateKey[],
        proofsEnabled = true
    ) {
        let network = await Mina.LocalBlockchain({ proofsEnabled });
        Mina.setActiveInstance(network);
        for (let account of accounts)
            network.addAccount(account.toPublicKey(), `${10n ** 15n}`);
        let slot = 0;
        for (let line of files.flatMap(readLines)) {
            let recorded = JSON.parse(line) as RecordedTransaction;
            slot = recorded.slot;
            network.setGlobalSlot(slot);
            let transaction = JSON.parse(recorded.transaction);
            await Mina.Transaction.fromJSON(transaction).send();
        }
        fs.writeFileSync(file, '');
        return new ChainRecorder(network, file, slot);
    }

    /**
     * Prove, sign, send and save a transaction
     */
    async send(
        sender: Mina.TestPublicKey,
        call: () => Promise<void>,
        keys: PrivateKey[] = []
    ) {
        let transaction = await Mina.transaction(sender, call);
        await transaction.prove();
        transaction.sign([sender.key, ...keys]);
        await transaction.send();
        let { globalSlotSinceGenesis } = this.network.getNetworkState();
        this.slot = Number(globalSlotSinceGenesis);
        let recorded: RecordedTransaction = {
            slot: this.slot,
            transaction: transaction.toJSON(),
        };
        fs.appendFileSync(this.file, `${JSON.stringify(recorded)}\n`);
    }
}

const readLines = (file: string) =>
    fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
