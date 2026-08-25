<script lang="ts">
  import { enhance } from "$app/forms";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const remaining = $derived(data.todos.filter((t) => !t.done).length);
</script>

<svelte:head><title>Todos</title></svelte:head>

<main class="mx-auto max-w-lg p-8">
  <h1 class="text-2xl font-semibold">Todos</h1>
  <p class="mt-1 text-sm text-gray-500">{remaining} remaining</p>

  <form method="POST" action="?/create" use:enhance class="mt-6 flex gap-2">
    <input
      name="title"
      placeholder="What needs doing?"
      class="flex-1 rounded border border-gray-300 px-3 py-2"
      required
    />
    <button type="submit" class="rounded bg-gray-900 px-4 py-2 text-white">Add</button>
  </form>

  {#if form?.error}
    <p class="mt-2 text-sm text-red-600">{form.error}</p>
  {/if}

  <ul class="mt-6 space-y-2">
    {#each data.todos as todo (todo.id)}
      <li class="flex items-center justify-between rounded border border-gray-200 px-3 py-2">
        <span class:line-through={todo.done} class:text-gray-400={todo.done}>{todo.title}</span>
        {#if !todo.done}
          <form method="POST" action="?/complete" use:enhance>
            <input type="hidden" name="id" value={todo.id} />
            <button type="submit" class="text-sm text-gray-500 hover:text-gray-900">Done</button>
          </form>
        {/if}
      </li>
    {:else}
      <li class="py-6 text-center text-sm text-gray-400">Nothing yet.</li>
    {/each}
  </ul>
</main>
