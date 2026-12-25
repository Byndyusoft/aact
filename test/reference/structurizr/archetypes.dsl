workspace {
  model {
    archetypes {
      service = container {
        technology Go
        tag Service
        description """
          Does
          one thing
        """
        properties {
          owner team-a
        }
      }
      sync = -> {
        technology HTTPS
        tags sync
      }
    }
    shop = softwareSystem "Shop" {
      api = service "API"
      web = service "Web" {
        technology "TypeScript"
      }
      web --sync-> api "calls"
    }
  }
}
