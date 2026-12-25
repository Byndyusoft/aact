workspace {
  model {
    user = person "User"
    shop = softwareSystem "Shop" {
      api = container "API"
      db = container "DB"
    }
    mail = softwareSystem "Mail"
    user -> api "uses"
    api -> db "reads"
    api -> mail "sends"
    !elements "->shop" {
      tags "calls-shop"
    }
    !elements "api->" {
      tags "used-by-api"
    }
    !relationships "*->*" {
      tags "all"
    }
    !element mail {
      description "Sends mail"
      properties {
        owner "ops"
      }
    }
  }
}
