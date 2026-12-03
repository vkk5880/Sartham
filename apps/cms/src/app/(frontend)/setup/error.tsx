'use client'

/** Fail-closed boundary for `/setup`: a fixed 503 message, no wizard inputs and no error details. */
export default function SetupError() {
  return (
    <main id="main-content" className="flex min-h-screen items-start justify-center bg-background px-4 py-10 text-foreground">
      <section role="alert" aria-labelledby="setup-unavailable-heading" className="max-w-lg rounded-lg border border-border p-6">
        <h1 id="setup-unavailable-heading" className="text-xl font-semibold">
          503 Service Unavailable
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Setup cannot start because the install state could not be verified. Check the server logs, then reload this page.
        </p>
      </section>
    </main>
  )
}
