import { Tab } from 'bootstrap'

const links = Array.from(
  document.querySelectorAll<HTMLAnchorElement>('[data-ol-bookmarkable-tab]')
)
const defaultLink = links.find(link => link.classList.contains('active'))

function showBookmarkedTab() {
  const hash = window.location.hash
  const link = hash ? links.find(link => link.hash === hash) : defaultLink
  if (link) {
    Tab.getOrCreateInstance(link).show()
  }
}

for (const link of links) {
  Tab.getOrCreateInstance(link)
  link.addEventListener('shown.bs.tab', () => {
    const { hash } = window.location
    if (link.hash !== hash && (hash || link !== defaultLink)) {
      // Preserve tab history without scrolling the active tab panel into view.
      window.history.pushState(null, '', link.hash)
    }
  })
}

window.addEventListener('hashchange', showBookmarkedTab)
showBookmarkedTab()
