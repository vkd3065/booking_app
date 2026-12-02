import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { categoryOf } from "@/lib/category";
import Booking from "./booking";
import SiteHeader from "./site-header";

// 매장 예약 화면 (기본 매장은 /, 다른 매장은 /s/매장주소)
export default async function StoreView({ slug }: { slug: string }) {
  const supabase = await createClient();

  const { data: auth } = await supabase.auth.getClaims();
  const userId = auth?.claims?.sub ?? "";

  const { data: profile } = await supabase
    .from("profiles")
    .select("name, score, is_admin, suspended_until")
    .eq("id", userId)
    .single();

  const { data: store } = await supabase.from("stores").select("id, name, category").eq("slug", slug).maybeSingle();
  if (!store) notFound();

  const { data: resources, error } = await supabase
    .from("resources")
    .select("id, name, open_hour, close_hour, price, capacity")
    .eq("store_id", store.id)
    .eq("active", true)
    .order("id");

  if (error) {
    return <p className="p-8">에러: {error.message}</p>;
  }

  // 내 예약 목록에는 다른 매장 예약도 나오므로, 예약 대상 이름 앞에 매장 이름을 붙여 둠
  const { data: all } = await supabase.from("resources").select("id, name, price, store_id, stores(name)");
  const names: Record<number, { name: string; price: number }> = {};
  for (const r of (all ?? []) as unknown as { id: number; name: string; price: number; store_id: number; stores: { name: string } | null }[]) {
    names[r.id] = { name: r.store_id === store.id ? r.name : `${r.stores?.name ?? ""} ${r.name}`, price: r.price };
  }

  const score = profile?.score ?? 100;

  return (
    <>
      <SiteHeader name={profile?.name ?? "회원"} isAdmin={!!profile?.is_admin} current={slug === "main" ? "book" : "stores"} />
      <main className="mx-auto w-full max-w-[1080px] px-4 py-6">
        <Booking
          userId={userId}
          storeName={store.name}
          group={categoryOf(store.category).group}
          resources={resources ?? []}
          names={names}
          score={score}
          suspendedUntil={profile?.suspended_until ?? null}
        />
      </main>
    </>
  );
}
