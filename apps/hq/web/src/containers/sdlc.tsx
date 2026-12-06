import { useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"

import type { SdlcRange } from "../../../src/metrics/constants"
import { HqError } from "../api/errors"
import { hqKeys } from "../api/query-keys"
import { ErrorBlock, LoadingBlock } from "../components/states"
import { useHq } from "../lib/use-hq"
import { SdlcHeader, SdlcPage } from "../pages/sdlc-page"

const asHqError = (error: unknown) =>
  error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })

/**
 * The SDLC screen. It reads `get_sdlc` for the range in the URL (the range is a link, so the URL is
 * the state) and renders it as it is; it sends no write.
 */
export function Sdlc({ range }: { range: SdlcRange }) {
  const { client } = useHq()
  const router = useRouter()
  const view = useQuery({
    queryKey: hqKeys.sdlc(range),
    queryFn: () => client.getSdlc({ range }),
  })
  const onRange = (next: SdlcRange) => {
    void router.navigate({ to: "/sdlc", search: { range: next } })
  }

  if (view.data === undefined) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <SdlcHeader range={range} onRange={onRange} />
        {view.isError ? (
          <ErrorBlock error={asHqError(view.error)} onRetry={() => void view.refetch()} />
        ) : (
          <LoadingBlock label="the SDLC metrics" />
        )}
      </div>
    )
  }
  return <SdlcPage view={view.data} range={range} onRange={onRange} />
}
