import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import ZoteroController from './ZoteroController.mjs'
import { searchItems, getItem } from './ZoteroDirectReferences.mjs'

export default {
  apply(webRouter) {
    // Get Zotero groups for the create-file modal
    webRouter.get(
      '/user/zotero/groups',
      AuthenticationController.requireLogin(),
      ZoteroController.getGroups
    )

    webRouter.get(
      '/user/zotero/collections',
      AuthenticationController.requireLogin(),
      ZoteroController.getCollections
    )

    webRouter.get(
      '/user/zotero/items',
      AuthenticationController.requireLogin(),
      searchItems
    )
    webRouter.get(
      '/user/zotero/item',
      AuthenticationController.requireLogin(),
      getItem
    )

    // Unlink Zotero account
    webRouter.delete(
      '/user/zotero',
      AuthenticationController.requireLogin(),
      ZoteroController.unlink
    )
    webRouter.get(
      '/user/zotero/status',
      AuthenticationController.requireLogin(),
      ZoteroController.getConnectionStatus
    )

    webRouter.get(
      '/user/zotero/oauth',
      AuthenticationController.requireLogin(),
      ZoteroController.oauth
    )
    // callback for Zotero OAuth flow
    webRouter.get(
      '/user/zotero/oauth/callback',
      AuthenticationController.requireLogin({ discardReturnUrl: true }),
      ZoteroController.oauthCallback
    )
  },
}
