import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { categoryOf } from "@/lib/category";
import SiteHeader from "../site-header";
import Tabs from "./tabs";

export default async function AdminPage() {
  const supabase = await createClient();

  const { data: auth } = await supabase.auth.getClaims();
  const userId = auth?.claims?.sub ?? "";

  const { data: profile } = await supabase
    .from("profiles")
    .select("name, is_admin")
    .eq("id", userId)
    .single();

  // 매장 주인이면 자기 매장 관리 메뉴, 사이트 관리자면 회원 전체 메뉴도
  const { data: store } = await supabase
    .from("stores")
    .select("id, name, category")
    .eq("owner_id", userId)
    .maybeSingle();
  const isAdmin = !!profile?.is_admin;

  if (!isAdmin && !store) {
    return (
      <>
        <SiteHeader name={profile?.name ?? "회원"} isAdmin={false} current="admin" />
        <main className="mx-auto w-full max-w-[1080px] px-4 py-6">
          <section className="box py-12 text-center">
            <p>매장 주인이나 관리자만 이용할 수 있는 화면입니다.</p>
            <Link href="/" className="btn mt-4 inline-block">
              예약 화면으로
            </Link>
          </section>
        </main>
      </>
    );
  }

  const { data: resources } = await supabase
    .from("resources")
    .select("id, name, open_hour, close_hour")
    .eq("store_id", store?.id ?? 0)
    .eq("active", true)
    .order("id");

  return (
    <>
      <SiteHeader name={profile?.name ?? "회원"} isAdmin={isAdmin} current={isAdmin ? "admin" : "store"} />
      <main className="mx-auto w-full max-w-[1080px] px-4 py-6">
        <Tabs
          resources={resources ?? []}
          storeId={store?.id ?? null}
          storeName={store?.name ?? ""}
          group={store ? categoryOf(store.category).group : false}
          isAdmin={isAdmin}
        />
      </main>
    </>
  );
}
