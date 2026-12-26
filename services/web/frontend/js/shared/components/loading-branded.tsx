import getMeta from '@/utils/meta'
import { isOverlope } from '@shared/overall-themes.mjs'

type LoadingBrandedTypes = {
  loadProgress: number // Percentage
  label?: string
  hasError?: boolean
}

export default function LoadingBranded({
  loadProgress,
  label,
  hasError = false,
}: LoadingBrandedTypes) {
  return (
    <>
      <div className="loading-screen-brand-container">
        {isOverlope(getMeta('ol-ExposedSettings')?.appName) ? (
          <span className="overlope-wordmark" aria-hidden="true" />
        ) : (
          <div
            className="loading-screen-brand"
            style={{ height: `${loadProgress}%` }}
          />
        )}
      </div>

      {!hasError && (
        <div className="h3 loading-screen-label" aria-live="polite">
          {label}
          <span className="loading-screen-ellip" aria-hidden="true">
            .
          </span>
          <span className="loading-screen-ellip" aria-hidden="true">
            .
          </span>
          <span className="loading-screen-ellip" aria-hidden="true">
            .
          </span>
        </div>
      )}
    </>
  )
}
