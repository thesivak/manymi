import type { Metadata } from "next";
import Link from "next/link";
import QRCode from "qrcode";
import { APP_URL, WAITLIST_PATH } from "@/lib/site-urls";

// Served at manymi.cz/ (the middleware rewrites "/" on the marketing domain to /site).
export const metadata: Metadata = {
  title: "Manymi — všechno pro fakturaci v jednom předplatném",
  description:
    "Kompletní česká online fakturace: prodej, nákup, banka, pokladna, sklad, export pro účetní a AI asistent přes MCP. Všechny funkce v jednom předplatném.",
  alternates: { canonical: "/" },
  openGraph: {
    title: "Manymi — česká fakturace stavěná pro AI",
    description: "Faktury, banka, pokladna, sklad i export pro účetní v jednom předplatném. Napojte Claude, ChatGPT nebo Grok.",
    url: "/",
  },
  twitter: {
    card: "summary_large_image",
    title: "Manymi — česká fakturace stavěná pro AI",
    description: "Faktury, banka, pokladna, sklad i export pro účetní v jednom předplatném. Napojte Claude, ChatGPT nebo Grok.",
  },
};

const NBSP = " ";

// Why Manymi: the positioning in three lines, shown right under the hero.
const PILLARS = [
  {
    title: "Všechno na jednom místě",
    body: "Prodej, nákup, banka, pokladna, sklad i podklady pro účetní. Nic nemusíte dokupovat ani propojovat s další aplikací.",
  },
  {
    title: "Jedno předplatné",
    body: "Žádné tarify, které schovají důležitou funkci, a žádné doplňky za příplatek. V předplatném je všechno.",
  },
  {
    title: "Pečlivě do detailu",
    body: "Doklady se všemi náležitostmi podle zákona o DPH, vektorové A4 PDF, ISDOC 6 a QR Platba podle standardu České bankovní asociace.",
  },
];

const FEATURES = [
  {
    title: "Faktury a další doklady",
    body: "Faktury, zálohy, daňové doklady k platbě, dobropisy, nabídky i prodejky. Ceny bez DPH i s DPH, cizí měny s kurzem ČNB, tisk česky nebo anglicky.",
  },
  {
    title: "Pravidelné faktury",
    body: "Nájem, paušál nebo předplatné nastavíte jednou jako vzor. Když přijde termín, vystavíte všechny splatné faktury jedním kliknutím.",
  },
  {
    title: "ARES a kontrola IČO",
    body: "Zadáte IČO a název, DIČ i adresa odběratele se načtou z ARES. Překlep v IČO odhalí kontrolní součet ještě před odesláním.",
  },
  {
    title: "QR Platba na každé faktuře",
    body: "Odběratel naskenuje QR kód v bankovní aplikaci a má vyplněný účet, částku i variabilní symbol.",
  },
  {
    title: "E-mail a upomínky",
    body: "Faktura odejde odběrateli e-mailem i s PDF. Když nezaplatí včas, upomínku pošlete jedním kliknutím.",
  },
  {
    title: "Banka a párování úhrad",
    body: "Nahrajete výpis z banky v CSV a Manymi spáruje platby s fakturami podle variabilního symbolu a částky.",
  },
  {
    title: "Pokladna",
    body: "Příjmové a výdajové pokladní doklady s průběžným zůstatkem. Hotovostní platby máte pod kontrolou.",
  },
  {
    title: "Náklady a inbox",
    body: "Přijaté faktury a účtenky na jednom místě. Z nahraného ISDOC souboru se vytěží dodavatel, částka i splatnost.",
  },
  {
    title: "Ceník a sklad",
    body: "Položky s cenou, DPH, SKU a EAN. Vystavená faktura sama odepíše zboží ze skladu a uvidíte, co se prodává.",
  },
  {
    title: "Podklady pro účetní",
    body: "Export do ISDOC, Pohoda XML a CSV. Účetní můžete pozvat přímo do aplikace k vaší firmě.",
  },
  {
    title: "Více firem pod jedním účtem",
    body: "Fakturujete za živnost i za s.r.o.? Mezi firmami přepínáte jedním kliknutím, bez dalšího přihlašování.",
  },
  {
    title: "Přechod z iDokladu",
    body: "Firmy, kontakty, historii dokladů i pravidelné faktury přenesete importem. Nezačínáte od nuly.",
  },
];

// AI assistants named on the page (text only, no logos: their names are third-party trademarks).
const AI_ASSISTANTS = ["Claude", "ChatGPT", "Grok"];

function WorksWith({ className }: { className?: string }) {
  return (
    <p className={`lp-works ${className ?? ""}`}>
      <span className="lp-works__label">Funguje s</span>
      {AI_ASSISTANTS.map((name) => (
        <span key={name} className="lp-works__name">
          {name}
        </span>
      ))}
      <span className="lp-works__more">a dalšími AI asistenty s podporou MCP</span>
    </p>
  );
}

// What people can ask their AI assistant; each line maps to a tool of the built-in MCP server.
const AI_PROMPTS = [
  {
    prompt: "Vystav fakturu Ateliéru Lípa za návrh loga, 45 000 Kč bez DPH.",
    result: "Dohledá odběratele v ARES a fakturu rovnou vystaví.",
    tool: "create_invoice",
  },
  {
    prompt: "Je už zaplacená faktura 2026-0149?",
    result: "Ukáže stav faktury i historii úhrad.",
    tool: "get_invoice",
  },
  {
    prompt: "Které faktury jsou po splatnosti?",
    result: "Vypíše dlužníky, čísla faktur i částky.",
    tool: "list_invoices",
  },
  {
    prompt: "Přišlo 20 000 Kč od Studia Brno, zapiš to k jejich faktuře.",
    result: "Zaeviduje plnou nebo částečnou úhradu.",
    tool: "record_payment",
  },
  {
    prompt: "Kolik jsem letos vyfakturoval a kolik mi kdo dluží?",
    result: "Shrne obrat, neuhrazené pohledávky a faktury po splatnosti.",
    tool: "get_dashboard_summary",
  },
];

const AI_STEPS = [
  {
    title: "Přidejte konektor",
    body: "V Claudovi nebo ChatGPT přidejte vlastní konektor s adresou app.manymi.cz/api/mcp. Žádný API klíč není potřeba.",
  },
  {
    title: "Přihlaste se a vyberte firmu",
    body: "Asistent vás pošle do Manymi. Vyberete firmu a povolíte přístup, odpojit ho jde kdykoli v Nastavení.",
  },
  {
    title: "Pište česky",
    body: "Asistent sám pozná, co má v Manymi udělat. Vy jen zkontrolujete výsledek.",
  },
];

const BETA_INCLUDES = [
  "Všechny moduly a funkce",
  "Bez omezení počtu dokladů",
  "Více firem pod jedním účtem",
  "Pozvánky pro účetní",
  "Odesílání faktur e-mailem s PDF",
  "Pravidelné faktury",
  "Import z iDokladu",
  "MCP server pro AI asistenty",
];

const FAQ = [
  {
    q: "Jak se dostanu dovnitř?",
    a: "Připojte se na waitlist. Přístupy pouštíme postupně a jakmile na vás přijde řada, pošleme vám e-mailem pozvánku. Registraci pak dokončíte jedním kliknutím.",
  },
  {
    q: "Kolik bude Manymi stát?",
    a: "Bude jedno předplatné se všemi funkcemi, bez dražších tarifů a doplňků. Cenu zveřejníme před koncem bety, do té doby platíte 0 Kč.",
  },
  {
    q: "Se kterými AI asistenty Manymi funguje?",
    a: "S každým, který umí připojit vzdálený MCP server, například Claude, ChatGPT nebo Grok. MCP je otevřený standard, přes který AI asistenti pracují s jinými aplikacemi.",
  },
  {
    q: "Uvidí AI asistent všechna moje data?",
    a: "Jen data firmy, kterou při připojení vyberete. Přístup můžete v Nastavení kdykoli odpojit a asistent ho okamžitě ztratí.",
  },
  {
    q: "Je Manymi pro plátce i neplátce DPH?",
    a: "Ano. Neplátci vystavují fakturu bez sloupců DPH, plátci daňový doklad s rekapitulací podle sazeb. Zvládne i přenesenou daňovou povinnost.",
  },
  {
    q: "Můžu přejít z iDokladu?",
    a: "Ano. Import přenese firmu, kontakty, historii vydaných i přijatých dokladů a pravidelné faktury. Stačí export souborů nebo API klíč z iDokladu.",
  },
  {
    q: "Kdo Manymi provozuje?",
    a: "Manymi vyvíjí a provozuje česká firma sivak.ai s.r.o. se sídlem v Praze (IČO 23010282). Úplné údaje najdete v patičce stránky, ozvat se můžete na podpora@manymi.cz.",
  },
  {
    q: "Podává Manymi daňová přiznání?",
    a: "Ne, záměrně. Manymi se soustředí na fakturaci, platby a podklady pro účetní. Přiznání k DPH ani daň z příjmů negeneruje.",
  },
];

// Sample invoice for the hero preview. The QR code is a real SPAYD payment string
// built on the Czech National Bank's sample account.
const SAMPLE_SPAYD =
  "SPD*1.0*ACC:CZ6508000000192000145399*AM:68970.00*CC:CZK*DT:20261214*X-VS:20260149*MSG:FAKTURA 2026-0149";

async function sampleQrSvg(): Promise<string> {
  return QRCode.toString(SAMPLE_SPAYD, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 0,
    color: { dark: "#0B1220", light: "#FFFFFF" },
  });
}

function ChatPreview() {
  return (
    <figure className="lp-chat" aria-label="Ukázka: AI asistent vystavuje fakturu přes Manymi">
      <figcaption className="lp-chat__head">
        <span>AI asistent</span>
        <span className="lp-chat__badge">
          <span className="lp-dot" aria-hidden="true" /> Manymi připojeno
        </span>
      </figcaption>
      <div className="lp-chat__body">
        <p className="lp-chat__user">
          Vystav fakturu Ateliéru Lípa: návrh loga za 45{NBSP}000{NBSP}Kč a grafiku úvodní
          stránky webu za 12{NBSP}000{NBSP}Kč, splatnost 14 dní.
        </p>
        <p className="lp-chat__tool mono">
          <span className="lp-dot" aria-hidden="true" /> manymi · create_invoice
        </p>
        <p className="lp-chat__bot">
          Hotovo. Faktura <strong>2026-0149</strong> na{" "}
          <strong className="num">68{NBSP}970{NBSP}Kč</strong> s DPH je vystavená a splatná
          14.{NBSP}12. Odběratele jsem ověřil v ARES.
        </p>
      </div>
    </figure>
  );
}

function InvoicePreview({ qrSvg }: { qrSvg: string }) {
  return (
    <figure className="lp-paper" aria-label="Ukázka faktury vystavené v Manymi">
      <div className="lp-paper__head">
        <div>
          <p className="lp-paper__supplier">Jana Nováková</p>
          <p className="lp-paper__meta num">IČO 12345679 · DIČ CZ12345679</p>
        </div>
        <div className="lp-paper__title">
          <p className="lp-paper__meta">Faktura — daňový doklad</p>
          <p className="lp-paper__number num">2026-0149</p>
        </div>
      </div>

      <div className="lp-paper__parties">
        <div>
          <p className="lp-paper__label">Odběratel</p>
          <p className="lp-paper__strong">Ateliér Lípa s.r.o.</p>
          <p className="lp-paper__meta num">Údolní 12, 602{NBSP}00 Brno</p>
          <p className="lp-paper__ares">
            <span className="lp-dot" aria-hidden="true" /> Ověřeno v ARES
          </p>
        </div>
        <dl className="lp-paper__dates num">
          <div>
            <dt>Vystaveno</dt>
            <dd>30.{NBSP}11.{NBSP}2026</dd>
          </div>
          <div>
            <dt>Splatnost</dt>
            <dd>14.{NBSP}12.{NBSP}2026</dd>
          </div>
          <div>
            <dt>VS</dt>
            <dd>20260149</dd>
          </div>
        </dl>
      </div>

      <table className="lp-paper__items num">
        <thead>
          <tr>
            <th scope="col">Položka</th>
            <th scope="col">Množství</th>
            <th scope="col">Celkem bez DPH</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Návrh loga a vizuální identity</td>
            <td>1 ks</td>
            <td>45{NBSP}000 Kč</td>
          </tr>
          <tr>
            <td>Grafika úvodní stránky webu</td>
            <td>1 ks</td>
            <td>12{NBSP}000 Kč</td>
          </tr>
        </tbody>
      </table>

      <div className="lp-paper__foot">
        <div className="lp-paper__qr">
          <span dangerouslySetInnerHTML={{ __html: qrSvg }} />
          <span className="lp-paper__meta">QR Platba</span>
        </div>
        <div className="lp-paper__total num">
          <p className="lp-paper__meta">DPH 21{NBSP}% · 11{NBSP}970 Kč</p>
          <p className="lp-paper__label">Celkem k úhradě</p>
          <p className="lp-paper__sum">68{NBSP}970 Kč</p>
        </div>
      </div>
    </figure>
  );
}

export default async function LandingPage() {
  const qrSvg = await sampleQrSvg();

  return (
    <main>
      <section className="container lp-hero">
        <div className="lp-hero__text">
          <p className="eyebrow">Kompletní česká fakturace · uzavřená beta</p>
          <h1 className="display h-hero">
            Celá fakturace v{NBSP}jednom předplatném.
            <span className="lp-hero__second"> Od základu stavěná pro{NBSP}AI.</span>
          </h1>
          <p className="lead lp-hero__lead">
            Faktury, nákupy, banka, pokladna, sklad i podklady pro účetní na jednom místě a bez
            doplňků za příplatek. Přes vestavěný MCP server navíc stačí napsat Claudovi, ChatGPT nebo
            Groku „vystav fakturu“ nebo „kdo mi dluží?“ a Manymi to vyřídí.
          </p>
          <div className="actions lp-hero__actions">
            <Link className="btn btn--primary btn--lg" href={WAITLIST_PATH}>
              Připojit se na waitlist
            </Link>
            <a className="link" href={`${APP_URL}/sign-up`}>
              Mám pozvánku, zaregistrovat se
            </a>
          </div>
          <p className="small muted">Během bety zdarma. Bez platební karty.</p>
          <WorksWith className="lp-works--hero" />
        </div>
        <div className="lp-hero__visual">
          <ChatPreview />
          <p className="lp-flow" aria-hidden="true">
            Vystaveno v Manymi
          </p>
          <InvoicePreview qrSvg={qrSvg} />
        </div>
      </section>

      <section className="container lp-section" aria-label="Proč Manymi">
        <hr className="rule" />
        <ul className="lp-steps lp-pillars">
          {PILLARS.map((pillar) => (
            <li key={pillar.title} className="lp-step">
              <h2 className="h3">{pillar.title}</h2>
              <p>{pillar.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section id="ai" className="container lp-section">
        <hr className="rule" />
        <div className="split">
          <div className="lp-section__head">
            <p className="eyebrow">AI asistent a MCP</p>
            <h2 className="display h2">Řekněte to svému AI asistentovi.</h2>
            <p className="lead">
              MCP je otevřený standard, přes který AI asistenti pracují s jinými aplikacemi. Manymi
              ho má vestavěný, takže Claude, ChatGPT, Grok nebo jiný asistent s podporou MCP umí vystavit
              fakturu, zkontrolovat platbu nebo shrnout, kdo vám dluží. Stačí napsat česky, co
              potřebujete.
            </p>
            <WorksWith />
          </div>
          <ul className="lp-prompts">
            {AI_PROMPTS.map((item) => (
              <li key={item.tool} className="lp-prompt">
                <p className="lp-prompt__text">„{item.prompt}“</p>
                <p className="lp-prompt__result">
                  {item.result} <span className="lp-prompt__tool mono">{item.tool}</span>
                </p>
              </li>
            ))}
          </ul>
        </div>
        <ol className="lp-steps">
          {AI_STEPS.map((step, index) => (
            <li key={step.title} className="lp-step">
              <span className="lp-feature__num num">{String(index + 1).padStart(2, "0")}</span>
              <h3 className="h3">{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="funkce" className="container lp-section">
        <hr className="rule" />
        <div className="lp-section__head">
          <p className="eyebrow">Co je v předplatném</p>
          <h2 className="display h2">Všechno, co k{NBSP}fakturaci potřebujete. Bez příplatků.</h2>
        </div>
        <ol className="lp-features">
          {FEATURES.map((feature, index) => (
            <li key={feature.title} className="lp-feature">
              <span className="lp-feature__num num">{String(index + 1).padStart(2, "0")}</span>
              <h3 className="h3">{feature.title}</h3>
              <p>{feature.body}</p>
            </li>
          ))}
        </ol>
        <div className="callout lp-callout">
          <p className="callout__title">Manymi záměrně nedělá daňová přiznání.</p>
          <p className="callout__body">
            Soustředíme se na fakturaci, platby a podklady pro účetní. Přiznání k DPH ani daň
            z příjmů nechte na účetní nebo daňovém poradci.
          </p>
        </div>
      </section>

      <section id="cenik" className="container lp-section">
        <hr className="rule" />
        <div className="split lp-pricing">
          <div className="lp-section__head">
            <p className="eyebrow">Ceník</p>
            <h2 className="display h2">Jedno předplatné. Všechny funkce.</h2>
            <p className="lead">
              Žádné tarify podle počtu faktur ani funkce schované za dražší balíček. Během uzavřené
              bety platíte 0{NBSP}Kč a cenu předplatného zveřejníme před jejím koncem.
            </p>
          </div>
          <div className="lp-plan">
            <div className="lp-plan__head">
              <div>
                <p className="lp-plan__name">Manymi</p>
                <p className="small muted">Během bety zdarma</p>
              </div>
              <p className="lp-plan__price num">
                0{NBSP}Kč <span className="lp-plan__per">/ měsíc</span>
              </p>
            </div>
            <ul className="lp-plan__list">
              {BETA_INCLUDES.map((item) => (
                <li key={item}>
                  <span className="lp-dot" aria-hidden="true" />
                  {item}
                </li>
              ))}
            </ul>
            <Link className="btn btn--primary lp-plan__cta" href={WAITLIST_PATH}>
              Připojit se na waitlist
            </Link>
          </div>
        </div>
      </section>

      <section id="otazky" className="container lp-section">
        <hr className="rule" />
        <div className="split">
          <div className="lp-section__head">
            <p className="eyebrow">Otázky</p>
            <h2 className="display h2">Na co se lidé ptají.</h2>
          </div>
          <div className="lp-faq">
            {FAQ.map((item) => (
              <details key={item.q} className="lp-faq__item">
                <summary>{item.q}</summary>
                <p>{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="container lp-section lp-final">
        <hr className="rule" />
        <div className="lp-final__in">
          <h2 className="display h2">Chcete Manymi zkusit mezi prvními?</h2>
          <div className="actions">
            <Link className="btn btn--primary btn--lg" href={WAITLIST_PATH}>
              Připojit se na waitlist
            </Link>
            <a className="link" href={`${APP_URL}/sign-in`}>
              Přihlásit se
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
