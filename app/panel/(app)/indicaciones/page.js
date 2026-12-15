import { redirect } from "next/navigation";

// Las indicaciones ahora son parte del entrenamiento de cada bot.
export default function Indicaciones() {
  redirect("/panel/entrenamiento?bot=tixy");
}
