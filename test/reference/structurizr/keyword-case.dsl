Workspace {
  !Const NAME "Shop"
  Model {
    shop = SoftwareSystem "${NAME}" {
      Description "Sells"
      Tags "a" "b"
      api = Container "API" {
        TECHNOLOGY "Go"
        URL "https://example.com/api"
      }
    }
    user = PERSON "User"
    user -> api "uses" {
      TAGS "sync"
    }
  }
}
