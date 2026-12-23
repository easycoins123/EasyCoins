import { Component, DestroyRef, HostListener, computed, inject, signal } from '@angular/core';
import { DecimalPipe, NgFor, NgIf } from '@angular/common';
import { RouterLink } from '@angular/router';
import type { Observable } from 'rxjs';

import { AdminApi, QueueJob } from '../api/admin-api.service';

/** How often an idle screen looks for a newly listed card. */
const IDLE_CHECK_MS = 15_000;

/** A second Enter inside this window is a double tap, not a decision. */
const DOUBLE_TAP_MS = 800;

/**
 * How long "I bought it" stays locked after its price is copied.
 *
 * Delivered cannot be undone, and nobody searches and buys a card this fast, so
 * an Enter inside this window is a slip and must not close the order.
 */
const CONFIRM_LOCK_MS = 5_000;

/** What the customer is told when their card comes back. Written for them, not for us. */
const RETURN_REASONS: readonly { label: string; text: string }[] = [
  {
    label: 'הקלף לא נמצא במרקט',
    text: 'חיפשנו את הקלף במרקט ולא מצאנו אותו. בדקו שהמכירה עדיין פעילה, העלו שוב לפי ההוראות ולחצו שוב על הכפתור.',
  },
  {
    label: 'המחיר לא תואם',
    text: 'מצאנו קלף, אבל מחיר ה-Buy Now שונה מהמחיר בהוראות. העלו אותו שוב במחיר המדויק ולחצו שוב על הכפתור.',
  },
  {
    label: 'הועלה קלף אחר',
    text: 'הקלף שהועלה שונה מהקלף שבהוראות. העלו את השחקן שמופיע כאן במחיר המדויק ולחצו שוב על הכפתור.',
  },
];

/**
 * Buying, one card at a time, driven by Enter.
 *
 * Enter takes the next card and copies its name, Enter copies the price, Enter
 * marks it bought. The search and the purchase happen in the game, by a person:
 * this page never talks to the game, and the last Enter is that person saying
 * they bought the card.
 */
@Component({
  selector: 'admin-work',
  standalone: true,
  imports: [RouterLink, DecimalPipe, NgFor, NgIf],
  template: `
    <p class="error" role="alert" *ngIf="error() as message">{{ message }}</p>
    <p class="done" role="status" *ngIf="notice() as message">{{ message }}</p>

    <section class="card empty" *ngIf="!job()">
      <h1>{{ loaded() ? 'אין כרגע קלפים לקנייה' : 'טוען…' }}</h1>
      <p class="muted" *ngIf="loaded()">המסך בודק לבד כל 15 שניות. אפשר להשאיר אותו פתוח.</p>
      <button *ngIf="skipped().length" (click)="unskip()">הצג שוב {{ skipped().length }} שדולגו</button>
    </section>

    <section class="card work" *ngIf="job() as j">
      <header>
        <a [routerLink]="['/jobs', j.id]">הזמנה {{ j.order.orderNumber }}</a>
        <span class="platform">{{ j.orderItem.platform.name['he'] || j.orderItem.platform.name['en'] }}</span>
        <span class="muted">ממתין {{ waited() }} דק׳ · בתור: {{ remaining() }}</span>
      </header>

      <ol>
        <li [class.now]="step() === 1" [class.past]="step() > 1">
          <span class="muted">שם השחקן</span>
          <strong>{{ j.customerInstruction?.playerName }}</strong>
          <button *ngIf="step() > 0" (click)="copy(j.customerInstruction!.playerName)">העתק שוב</button>
        </li>
        <li *ngFor="let trade of trades(); let i = index"
            [class.now]="step() === i + 2" [class.past]="step() > i + 2">
          <span class="muted">מחיר BIN מדויק{{ trades().length > 1 ? ' (' + (i + 1) + ' מתוך ' + trades().length + ')' : '' }}</span>
          <strong class="num">{{ trade.binPrice | number }}</strong>
          <button *ngIf="step() > 0" (click)="copy('' + trade.binPrice)">העתק שוב</button>
        </li>
      </ol>

      <p class="hint" aria-live="polite">{{ hint() }}</p>

      <div class="actions" *ngIf="!returning()">
        <button class="primary go" (click)="advance()" [disabled]="busy() || locked()">{{ action() }} <kbd>Enter</kbd></button>
        <button (click)="skip()" [disabled]="busy() || bought() > 0">דלג <kbd>S</kbd></button>
        <button *ngIf="step() > 0" (click)="returning.set(true)" [disabled]="busy() || bought() > 0">
          החזר ללקוח <kbd>R</kbd>
        </button>
      </div>
      <p class="muted" *ngIf="bought() > 0">
        כבר נקנה קלף אחד בהזמנה הזו, ולכן אי אפשר לדלג או להחזיר ללקוח. אם השני לא נמצא, השאירו את ההזמנה פתוחה וטפלו מול הלקוח.
      </p>

      <div class="reasons" *ngIf="returning()">
        <p>מה הבעיה? הלקוח יראה הסבר ויתבקש להעלות שוב.</p>
        <button *ngFor="let reason of reasons; let i = index" (click)="giveBack(i)" [disabled]="busy()">
          <kbd>{{ i + 1 }}</kbd> {{ reason.label }}
        </button>
        <button (click)="returning.set(false)"><kbd>Esc</kbd> ביטול</button>
      </div>
    </section>
  `,
  styles: [
    `
      .empty { text-align: center; padding: 3rem 1rem; }
      .work { max-width: 640px; margin: 0 auto; }
      header { display: flex; flex-wrap: wrap; align-items: center; gap: 0.8rem; }
      .platform { font-weight: 700; padding: 0.1rem 0.7rem; border: 1px solid var(--warn); border-radius: 999px; color: var(--warn); }
      ol { list-style: none; margin: 1rem 0; padding: 0; display: grid; gap: 0.6rem; }
      li { display: grid; grid-template-columns: 1fr auto; align-items: center; padding: 0.7rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius); }
      li .muted { grid-column: 1 / -1; font-size: 0.82rem; }
      li strong { font-size: 1.6rem; overflow-wrap: anywhere; }
      li.now { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
      li.past { opacity: 0.6; }
      .num { direction: ltr; text-align: right; }
      .hint { font-size: 1.05rem; font-weight: 600; min-height: 1.6em; }
      .actions { display: flex; flex-wrap: wrap; gap: 0.6rem; }
      .go { flex: 1 1 240px; padding: 0.9rem; font-size: 1.1rem; font-weight: 700; }
      .reasons { display: grid; gap: 0.5rem; }
      .reasons p { margin: 0; }
      .reasons button { text-align: right; }
      kbd { font: inherit; font-size: 0.75em; padding: 0 0.4em; border: 1px solid currentColor; border-radius: 4px; opacity: 0.75; }
      .done { color: var(--ok); font-weight: 600; }
    `,
  ],
})
export class WorkPage {
  private readonly api = inject(AdminApi);

  readonly reasons = RETURN_REASONS;

  readonly job = signal<QueueJob | null>(null);
  readonly remaining = signal(0);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly returning = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly skipped = signal<readonly string[]>([]);

  /** 0: not taken. 1: name copied. 2 and up: the price of listing `step - 1` copied. */
  readonly step = signal(0);

  readonly trades = computed(() => this.job()?.customerInstruction?.trades ?? []);
  /** Listings already bought on this order: each price after the first means one more. */
  readonly bought = computed(() => Math.max(0, this.step() - 2));
  private readonly isLast = computed(() => this.step() === this.trades().length + 1);

  readonly action = computed(() =>
    this.step() === 0
      ? 'קח והעתק שם'
      : this.step() === 1
        ? 'העתק מחיר'
        : this.isLast()
          ? 'קניתי, סמן כסופק'
          : 'קניתי, העתק את המחיר הבא',
  );

  readonly hint = computed(() => {
    if (this.step() === 0) {
      return 'ההזמנה הבאה בתור.';
    }
    const copied = this.copyFailed() ? 'ההעתקה נחסמה בדפדפן, הקלידו ידנית.' : 'הועתק.';
    return this.step() === 1
      ? `${copied} חפשו את השחקן במשחק וחזרו לכאן.`
      : `${copied} ודאו שהמחיר זהה וקנו. אשרו כאן רק אחרי שהקנייה הצליחה.`;
  });

  private readonly now = signal(Date.now());
  readonly waited = computed(() => {
    const since = this.job()?.readyAt;
    return since ? Math.max(0, Math.floor((this.now() - Date.parse(since)) / 60_000)) : 0;
  });

  readonly copyFailed = signal(false);
  readonly locked = signal(false);
  private unlock: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.load();
    // Only an idle screen refetches, so a card never changes under the operator.
    const timer = setInterval(() => {
      this.now.set(Date.now());
      if (!this.job() && !this.busy()) {
        this.load();
      }
    }, IDLE_CHECK_MS);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      clearTimeout(this.unlock);
    });
  }

  /** Physical keys, so the shortcuts work on a Hebrew layout too. */
  @HostListener('document:keydown', ['$event'])
  onKey(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || !this.job()) {
      return;
    }

    if (event.key === 'Enter') {
      // A link or another button keeps its own Enter.
      if ((event.target as Element).closest?.('a, button:not(.go)')) {
        return;
      }
      event.preventDefault();
      if (!event.repeat && !this.returning()) {
        this.advance();
      }
      return;
    }
    if (event.repeat) {
      return;
    }

    if (this.returning()) {
      const index = ['1', '2', '3'].indexOf(event.key);
      if (event.key === 'Escape') {
        this.returning.set(false);
      } else if (index >= 0) {
        this.giveBack(index);
      }
    } else if (event.code === 'KeyS' && this.bought() === 0) {
      this.skip();
    } else if (event.code === 'KeyR' && this.step() > 0 && this.bought() === 0) {
      this.returning.set(true);
    }
  }

  advance(): void {
    const job = this.job();
    const instruction = job?.customerInstruction;
    if (!job || !instruction || this.busy() || this.locked()) {
      return;
    }
    this.error.set(null);
    this.notice.set(null);

    if (this.step() === 0) {
      // Copied inside the key press: browsers refuse a clipboard write after a wait.
      this.copy(instruction.playerName);
      this.run(this.api.claim(job.id), () => this.moveTo(1), () => this.load());
    } else if (this.isLast()) {
      this.run(
        this.api.deliver(job.id, {
          kind: 'TRADE',
          playerName: instruction.playerName,
          deliveredCoins: instruction.deliveredCoins,
        }),
        () => this.finished(job),
        () => this.checkDelivered(job),
      );
    } else {
      this.copy(String(this.trades()[this.step() - 1].binPrice));
      this.moveTo(this.step() + 1);
    }
  }

  skip(): void {
    const job = this.job();
    if (!job || this.busy()) {
      return;
    }
    const pass = () => {
      this.skipped.update((ids) => [...ids, job.id]);
      this.load();
    };
    this.error.set(null);
    this.notice.set(null);
    // A card taken on an earlier visit is still held at step 0, so hand it back too.
    if (job.operatorId || this.step() > 0) {
      this.run(this.api.release(job.id), pass);
    } else {
      pass();
    }
  }

  unskip(): void {
    this.skipped.set([]);
    this.load();
  }

  giveBack(index: number): void {
    const job = this.job();
    if (!job || this.busy()) {
      return;
    }
    this.error.set(null);
    this.run(this.api.returnToCustomer(job.id, RETURN_REASONS[index].text), () => {
      this.notice.set(`הזמנה ${job.order.orderNumber} הוחזרה ללקוח.`);
      this.load();
    });
  }

  /** Plain digits for a price: the game's search field rejects separators. */
  copy(value: string): void {
    // The synchronous path first: it needs no permission, only the key press.
    if (copyNow(value)) {
      this.copyFailed.set(false);
      return;
    }
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(value))
      .then(
        () => this.copyFailed.set(false),
        () => this.copyFailed.set(true),
      );
  }

  private load(): void {
    this.busy.set(true);
    this.api.nextWork(this.skipped()).subscribe({
      next: ({ job, remaining }) => {
        this.job.set(job);
        this.remaining.set(remaining);
        this.now.set(Date.now());
        this.returning.set(false);
        this.loaded.set(true);
        this.busy.set(false);
        this.moveTo(0);
      },
      error: (error: Error) => {
        this.error.set(error.message);
        this.busy.set(false);
      },
    });
  }

  private finished(job: QueueJob): void {
    this.notice.set(`הזמנה ${job.order.orderNumber} סופקה.`);
    this.error.set(null);
    this.load();
  }

  /** A lost response is not a lost delivery: ask where the job is before showing an error. */
  private checkDelivered(job: QueueJob): void {
    this.api.job(job.id).subscribe({
      next: (current) => {
        if (current.status === 'DELIVERED') {
          this.finished(job);
        }
      },
      error: () => undefined, // The delivery error is already on screen.
    });
  }

  private moveTo(step: number): void {
    this.step.set(step);
    this.locked.set(true);
    clearTimeout(this.unlock);
    this.unlock = setTimeout(
      () => this.locked.set(false),
      step >= 2 ? CONFIRM_LOCK_MS : DOUBLE_TAP_MS,
    );
  }

  private run(action: Observable<unknown>, done: () => void, failed?: () => void): void {
    this.busy.set(true);
    action.subscribe({
      next: () => {
        this.busy.set(false);
        done();
      },
      error: (error: Error) => {
        this.busy.set(false);
        this.error.set(error.message);
        failed?.();
      },
    });
  }
}

/** Copies through a throwaway field. Returns whether the browser did it. */
function copyNow(value: string): boolean {
  const field = document.createElement('textarea');
  const focused = document.activeElement as HTMLElement | null;
  field.value = value;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(field);
  field.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    // Reported through the return value; the caller has another way to try.
  }
  field.remove();
  focused?.focus?.();
  return copied;
}
