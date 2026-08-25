// DELETE ME — the example slice, and the reference for how a route reaches the API.
import { fail } from "@sveltejs/kit";
import { apiClient } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ platform }) => {
  const res = await apiClient(platform).todos.$get();
  if (!res.ok) throw new Error(`api returned ${res.status}`);
  // Fully typed from apps/api's chained route definitions — no codegen, no duplication.
  return { todos: await res.json() };
};

export const actions: Actions = {
  create: async ({ request, platform }) => {
    const form = await request.formData();
    const title = String(form.get("title") ?? "").trim();
    if (!title) return fail(400, { error: "Title is required" });

    const res = await apiClient(platform).todos.$post({ json: { title } });
    if (!res.ok) return fail(res.status, { error: "Could not create that todo" });
    return { created: true };
  },

  complete: async ({ request, platform }) => {
    const form = await request.formData();
    const id = String(form.get("id") ?? "");
    const res = await apiClient(platform).todos[":id"].done.$patch({ param: { id } });
    if (!res.ok) return fail(res.status, { error: "Could not update that todo" });
    return { completed: true };
  },
};
