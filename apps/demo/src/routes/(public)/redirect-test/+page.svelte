<script lang="ts">
	// Hook redirects the client router must survive, gated in src/hooks.server.ts.
	// Each target answers only its data request with a redirect; a full page load
	// renders it normally.
</script>

<section class="mx-auto max-w-2xl space-y-4 px-4 py-10">
	<h1 class="text-2xl font-bold">Hook redirects</h1>
	<div class="flex flex-col gap-2">
		<a class="underline" href="/redirect-test/rotate">Rotates a cookie, then redirects to itself</a>
		<a class="underline" href="/redirect-test/loop">Always redirects to itself</a>
		<a class="underline" href="/redirect-test/bad">Redirects to a javascript: URL</a>
		<a class="underline" href="/redirect-test/empty">Redirects with an empty Location</a>
		<a class="underline" href="/redirect-test/hop/a">Redirects back and forth between two pages</a>
		<a class="underline" href="/redirect-test/step/0">Each refresh redirects to the next step</a>
	</div>
	<p class="text-sm text-muted-foreground">
		The first renders client-side after one retry. The second reloads the page once. The third shows
		the error page. The fourth reloads like the second. The fifth reloads after more than 20
		redirects. The sixth never reloads.
	</p>
</section>
