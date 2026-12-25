workspace {
  model {
    user = person "U. Ser"
    shop = softwareSystem "Shop v1.2" {
      api = container "A/P.I" {
        card = component "Card.X"
      }
      db = container "DB"
      api -> db "Reads"
      card -> db "Wri.tes"
    }
    !element "Person://U Ser" {
      tags t1
    }
    !element "SoftwareSystem://Shop v12" {
      tags t2
    }
    !element "Container://Shop v12.API" {
      tags t3
    }
    !element "Component://Shop v12.API.CardX" {
      tags t4
    }
    !relationship "Relationship://Container://Shop v12.API -> Container://Shop v12.DB (Reads)" {
      tags t5
    }
    !relationship "Relationship://Component://Shop v12.API.CardX -> Container://Shop v12.DB (Wri.tes)" {
      tags t6
    }
  }
}
