import type { KeyValue } from "../../core/store";
import { AppError, type Account, type MessageSummary, type MoveAction, type OriginalLocation } from "../../core/types";
import type { ListOptions, ListResult, MailProvider, ProviderInfo, RestoreResult } from "../types";

const KEY = "sampleMailbox";
const ME = "you@sample.example";

interface SampleMessage extends Omit<MessageSummary, "inInbox" | "original"> {
  folder: string;
}

export const SAMPLE_INFO: ProviderInfo = {
  id: "sample",
  label: "Sample mailbox",
  covers: "Made-up messages stored on this device, for trying the app without connecting a real account",
  origins: [],
  permissions: [],
  limits: ["Nothing here is real email. No account is contacted."],
  folders: { spam: "Spam", trash: "Trash" },
};

const HOUR = 3_600_000;
type Seed = [from: string, name: string, to: string, subject: string];
const SEED: Seed[] = [
  ["aylin@school.example", "Aylin", ME, "Lesson plan for Thursday"],
  ["deals@megaprizes.example", "Mega Prizes", ME, "You have WON a gift card"],
  ["claims@mail.megaprizes.example", "Mega Prizes", ME, "Final notice: claim your prize now"],
  ["news@gardenclub.example", "Garden Club", "you+garden@sample.example", "January newsletter"],
  ["offers@cheapmeds.example", "Discount Pharmacy", ME, "Limited time offer, 90% off"],
  ["bank@citybank.example", "City Bank", ME, "Your monthly statement is ready"],
  ["promo@shoebarn.example", "Shoe Barn", "you+shop@sample.example", "Limited time offer on boots"],
  ["partner@adnetwork.example", "Ad Network", "you+shop@sample.example", "Exclusive deals picked for you"],
  ["deals@megaprizes.example", "Mega Prizes", ME, "Spin the wheel again today"],
  ["murat@family.example", "Murat", ME, "Dinner on Sunday?"],
];
const NEW_MAIL: Seed[] = [
  ["deals@megaprizes.example", "Mega Prizes", ME, "One last chance to win"],
  ["offers@cheapmeds.example", "Discount Pharmacy", ME, "Limited time offer ends tonight"],
  ["aylin@school.example", "Aylin", ME, "Re: Lesson plan for Thursday"],
];

export class SampleProvider implements MailProvider {
  readonly info = SAMPLE_INFO;
  readonly configured = true;

  constructor(private readonly area: KeyValue, private readonly now: () => number = Date.now) {}

  private async load(): Promise<SampleMessage[]> {
    return ((await this.area.get(KEY))[KEY] as SampleMessage[] | undefined) ?? [];
  }
  private save = (messages: SampleMessage[]) => this.area.set({ [KEY]: messages });

  private build([from, fromName, to, subject]: Seed, receivedAt: number): SampleMessage {
    return { id: crypto.randomUUID(), from, fromName, recipients: [to], subject, receivedAt, folder: "inbox" };
  }

  async connect(): Promise<string> {
    await this.save(SEED.map((seed, i) => this.build(seed, this.now() - (i + 1) * 5 * HOUR)));
    return ME;
  }

  /** Pretends that new mail has just arrived, so automation can be tried. */
  async deliver(): Promise<void> {
    await this.save([...NEW_MAIL.map((seed) => this.build(seed, this.now())), ...(await this.load())]);
  }

  async disconnect(): Promise<{ revoked: boolean }> {
    await this.area.remove(KEY);
    return { revoked: true };
  }

  async listInbox(_account: Account, options: ListOptions): Promise<ListResult> {
    const all = (await this.load())
      .filter((m) => m.folder === "inbox" && m.receivedAt >= (options.since ?? 0) && !options.skip?.(m.id))
      .sort((a, b) => (options.order === "oldest" ? a.receivedAt - b.receivedAt : b.receivedAt - a.receivedAt));
    return { messages: all.slice(0, options.limit).map(toSummary), truncated: all.length > options.limit };
  }

  async getMessage(_account: Account, id: string): Promise<MessageSummary | null> {
    const found = (await this.load()).find((m) => m.id === id);
    return found ? toSummary(found) : null;
  }

  async move(_account: Account, id: string, action: MoveAction): Promise<void> {
    await this.place(id, action);
  }

  async restore(_account: Account, id: string, action: MoveAction, original: OriginalLocation): Promise<RestoreResult> {
    const found = (await this.load()).find((m) => m.id === id);
    if (!found) return "gone";
    if (found.folder !== action) return "already-moved";
    await this.place(id, original.folderId ?? "inbox");
    return "restored";
  }

  private async place(id: string, folder: string): Promise<void> {
    const all = await this.load();
    const found = all.find((m) => m.id === id);
    if (!found) throw new AppError("not-found", "That message is no longer in the mailbox.");
    found.folder = folder;
    await this.save(all);
  }
}

function toSummary({ folder, ...rest }: SampleMessage): MessageSummary {
  return { ...rest, inInbox: folder === "inbox", original: { folderId: folder } };
}
