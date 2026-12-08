import { useState } from "react";
import { api, go, type Pick, picks } from "../api.ts";
import { Err, useAction } from "../hooks.tsx";
import { BriefForm } from "./BriefForm.tsx";

export function NewDraft() {
  const [chosen, setChosen] = useState<Pick[]>(picks.get());
  const act = useAction();
  return (
    <>
      <h1>新しい下書き</h1>
      <p className="muted">
        今有効な学習成果物で始め、この下書きは最後までその版を使います。次に、企画 → 構成 → 本文の順に、1 段階ずつ確かめながら進めます。
      </p>
      <BriefForm
        picks={chosen}
        onPicks={(p) => {
          picks.set(p);
          setChosen(p);
        }}
        submit="下書きを作る"
        busy={act.busy}
        onSubmit={(v) =>
          act.run(async () => {
            const d = await api<{ id: string }>("/drafts", { body: v });
            picks.set([]);
            go(`/drafts/${d.id}`);
          })
        }
      />
      <Err error={act.error} />
    </>
  );
}
