import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { categoryOf, methodText } from "@/lib/category";
import SiteHeader from "../site-header";

// 매장 목록: 매장을 골라 그 매장 예약 화면으로
export default async function Stores() {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  const userId = auth?.claims?.sub ?? "";

  const { data: profile } = await supabase.from("profiles").select("name, is_admin").eq("id", userId).single();
  const { data: stores } = await supabase.from("stores").select("id, name, slug, category").order("id");
  // 예약 받는 대상 수 (숨긴 대상은 빼고)
  const { data: resources } = await supabase.from("resources").select("store_id").eq("active", true);
  const countOf = (id: number) => (resources ?? []).filter((r) => r.store_id === id).length;

  return (
    <>
      <SiteHeader name={profile?.name ?? "회원"} isAdmin={!!profile?.is_admin} current="stores" />
      <main className="mx-auto w-full max-w-[1080px] px-4 py-6">
        <section className="box">
          <h2 className="tit">매장 목록</h2>
          <div className="overflow-x-auto">
            <table className="list">
              <thead>
                <tr>
                  <th>매장</th>
                  <th>업종</th>
                  <th>예약 방식</th>
                  <th>예약 대상</th>
                  <th className="w-28"></th>
                </tr>
              </thead>
              <tbody>
                {(stores ?? []).map((s) => {
                  const cat = categoryOf(s.category);
                  const href = s.slug === "main" ? "/" : `/s/${s.slug}`;
                  return (
                    <tr key={s.id}>
                      <td>
                        <span className="font-semibold">{s.name}</span>
                        <span className="num block text-xs text-sub">{href}</span>
                      </td>
                      <td>{cat.name}</td>
                      <td>{methodText(cat.group)}</td>
                      <td className="num">{countOf(s.id)}개</td>
                      <td>
                        {countOf(s.id) > 0 ? (
                          <Link href={href} className="btn btn-main">
                            예약하기
                          </Link>
                        ) : (
                          <span className="text-xs text-sub">준비 중</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-sub">※ 신용 점수는 매장과 관계없이 회원 한 명당 하나입니다.</p>
        </section>
      </main>
    </>
  );
}
