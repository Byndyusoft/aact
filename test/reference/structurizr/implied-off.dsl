workspace {
  !impliedRelationships false
  model {
    user = person "User"
    shop = softwareSystem "Shop" {
      api = container "API"
    }
    user -> api "uses"
    !elements "->shop" {
      tags "calls-shop"
    }
  }
}
